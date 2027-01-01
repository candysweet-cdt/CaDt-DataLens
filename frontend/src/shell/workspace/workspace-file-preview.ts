import {el} from '../../core/dom.ts';
import {createButton, createModal} from '../../core/ui/public.ts';
import type {WorkspaceReference} from '../../core/workspace/workspace-profile-path.ts';

type PreviewPort = {WorkspacePreviewFile?: (ref: WorkspaceReference, revision: number, limit: number) => Promise<unknown>};
type PreviewReply = WorkspaceReference & {revision: number; text: string; byteCount: number};
const MAX_PREVIEW_BYTES = 1 << 20;
type PreviewOptions = {line?: number; isCurrent?: () => boolean; expected?: string};

function lineSpan(text: string, line: number): {start: number; end: number} | null {
    if (!Number.isSafeInteger(line) || line <= 0 || !text) return null;
    let start = 0;
    for (let n = 1; n < line; n++) {
        const next = text.indexOf('\n', start);
        if (next < 0 || next + 1 === text.length) return null;
        start = next + 1;
    }
    const ending = text.indexOf('\n', start);
    return {start, end: ending < 0 ? text.length : ending};
}

function matchesPreview(input: unknown, ref: WorkspaceReference, revision: number): input is PreviewReply {
    if (!input || typeof input !== 'object') return false;
    const p = input as Partial<PreviewReply>;
    return p.workspaceId === ref.workspaceId && p.rootId === ref.rootId && p.relativePath === ref.relativePath &&
        p.revision === revision && typeof p.text === 'string' && typeof p.byteCount === 'number' &&
        p.byteCount >= 0 && p.byteCount <= MAX_PREVIEW_BYTES && p.text.length <= MAX_PREVIEW_BYTES;
}

export function createWorkspaceFilePreview(backend: PreviewPort, copyPath: (path: string) => void) {
    let active: (() => void) | undefined;
    return async (ref: WorkspaceReference, revision: number, path: string, opts?: PreviewOptions) => {
        if (opts?.isCurrent && !opts.isCurrent()) return;
        active?.();
        const title = path + ' · 只读预览';
        let live = true;
        const cancel = createButton({label: '关闭', onClick: () => close()});
        const copy = createButton({label: '复制工作区路径', onClick: () => {
            if (!opts?.isCurrent || opts.isCurrent()) copyPath(path);
        }});
        const status = el('p', 'workspace-profile-message', '正在读取…');
        status.setAttribute('role', 'status');
        const modal = createModal({
            id: 'workspace-profile-preview', mask: 'auto', ariaLabel: title, restoreFocus: true,
            initialFocus: cancel,
            onClose: () => { release(); },
            cardClass: ['workspace-editor-dialog'],
        });
        function release() {
            live = false;
            if (active === close) active = undefined;
        }
        function close() { release(); modal.close(); }
        active = close;
        const content = el('div', 'workspace-profile-preview-content');
        content.append(status);
        modal.open({title, body: content, footer: [copy, cancel]});
        try {
            const raw: unknown = await backend.WorkspacePreviewFile?.(ref, revision, MAX_PREVIEW_BYTES);
            if (!live) return;
            if (opts?.isCurrent && !opts.isCurrent()) {
                status.textContent = '来源已变化，请从当前工作区重新搜索。';
                return;
            }
            if (!matchesPreview(raw, ref, revision)) throw Error('没有收到对应文件的预览结果。');
            const text = el('pre', 'workspace-profile-preview-text', raw.text);
            text.tabIndex = 0;
            text.setAttribute('aria-label', '只读文件内容');
            const requestedLine = opts?.line ?? 0;
            if (!requestedLine) {
                content.replaceChildren(text);
                return;
            }
            if (opts?.expected !== undefined) {
                const lines = raw.text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
                const count = opts.expected.split('\n').length;
                if (lines.slice(requestedLine - 1, requestedLine - 1 + count).join('\n') !== opts.expected) {
                    status.textContent = '源码已变化，请重新核对依据。';
                    return;
                }
                raw.text = lines.join('\n');
            }
            const span = lineSpan(raw.text, requestedLine);
            if (!span) {
                status.textContent = '该行已不在文件中，无法定位。';
                content.replaceChildren(status, text);
                return;
            }
            const mark = el('mark', 'workspace-profile-preview-mark', raw.text.slice(span.start, span.end));
            mark.setAttribute('aria-label', '搜索命中第 ' + requestedLine + ' 行');
            text.replaceChildren(
                document.createTextNode(raw.text.slice(0, span.start)),
                mark,
                document.createTextNode(raw.text.slice(span.end)),
            );
            content.replaceChildren(text);
            if (typeof mark.scrollIntoView === 'function') mark.scrollIntoView({block: 'center'});
        } catch (e) {
            if (live) status.textContent = e instanceof Error ? e.message : '暂不能预览此文件。';
        }
    };
}
