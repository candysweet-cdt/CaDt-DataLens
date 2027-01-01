// ai-attachment-block.ts：直发、插话和输入预算共享附件格式，按有效附件计数。
// 不从路径或引用中加载实际文件。
import {escapeXmlText} from './ai-persona.ts';

function formatAttachmentBlock(item: any) {
    if (!item) return '';
    const escAttr = (value: unknown) => escapeXmlText(value).replace(/"/g, '&quot;');
    if (item.kind === 'skill') {
        return '<skill_manual name="' + escAttr(item.label) + '">\n' + item.content + '\n</skill_manual>';
    }
    if (item.kind === 'reference') {
        return '<file_reference name="' + escAttr(item.label) + '" path="' + escAttr(item.path) + '" />';
    }
    if (item.kind === 'selection_reference') {
        const start = item.start || {};
        const end = item.end || {};
        return '<selection_reference name="' + escAttr(item.label) + '" path="' + escAttr(item.path) + '"' +
            ' startLine="' + (Number(start.line) || 1) + '" startColumn="' + (Number(start.column) || 1) + '"' +
            ' endLine="' + (Number(end.line) || 1) + '" endColumn="' + (Number(end.column) || 1) + '" />';
    }
    if (item.kind === 'element') {
        // 内置浏览器拾取：每题元素给一行结构化标签（模型按 selector / component.file 检索源码），
        // 正文保留人类可读摘要（尺寸、颜色、字体、文本、HTML 片段）。
        const picks = Array.isArray(item.picks) ? item.picks : [];
        if (!picks.length) {
            return '<attachment name="' + escAttr(item.label) + '">\n' + item.content + '\n</attachment>';
        }
        const refs = picks.map((pick: any) => {
            const rect = pick && pick.rect ? pick.rect.w + 'x' + pick.rect.h : '';
            const styles = (pick && pick.styles) || {};
            const fw = (pick && pick.framework) || {};
            const font = [styles.fontSize, styles.fontFamily].filter(Boolean).join(' ');
            return '<element_reference url="' + escAttr(item.url) + '" selector="' + escAttr(pick && pick.selector) + '"' +
                (pick && pick.framePath ? ' frame="' + escAttr(pick.framePath) + '"' : '') +
                (rect ? ' rect="' + escAttr(rect) + '"' : '') +
                (styles.color ? ' color="' + escAttr(styles.color) + '"' : '') +
                (font ? ' font="' + escAttr(font) + '"' : '') +
                (fw.name ? ' component="' + escAttr(fw.name) + '"' : '') +
                (fw.file ? ' file="' + escAttr(fw.file) + '"' : '') +
                (fw.line ? ' line="' + (Number(fw.line) || 0) + '"' : '') +
                ' />';
        }).join('\n');
        return refs + '\n<attachment name="' + escAttr(item.label) + '">\n' + item.content + '\n</attachment>';
    }
    const attrs = ' name="' + escAttr(item.label) + '"' +
        (item.path ? ' path="' + escAttr(item.path) + '"' : '');
    return '<attachment' + attrs + '>\n' + item.content + '\n</attachment>';
}

export function renderPromptAttachments(items:readonly unknown[]) {
    const rendered=items.map(formatAttachmentBlock).filter(Boolean);
    return rendered.length?'<attachments>\n'+rendered.join('\n\n')+'\n</attachments>':'';
}
