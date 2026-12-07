// 代码围栏与公式块的范围解析：进入专用编辑区时定位语言、正文与围栏字符。
// 纯函数：输入块原文（LF）与块起始绝对偏移，输出各部分的绝对范围。
// 解析失败返回 undefined，块退回源码编辑（与不可投影块同一兜底路径）。

export type MarkdownFence = {
    indent: number;
    marker: string;
    infoStart: number;
    infoEnd: number;
    bodyStart: number;
    bodyEnd: number;
    lang: string;
    terminated: boolean;
};

export type MathBlock = {
    bodyStart: number;
    bodyEnd: number;
    terminated: boolean;
};

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})([^\n]*)/;

/**
 * 解析代码围栏（``` 或 ~~~）。info 为 mermaid 时返回 undefined——
 * mermaid 围栏继续走现有预览路径，图表占位由共享渲染链维护。
 */
export function parseMarkdownFence(raw: string, base: number): MarkdownFence | undefined {
    const open = FENCE_OPEN.exec(raw);
    if (!open) return;
    const indent = open[1].length;
    const marker = open[2];
    const char = marker[0];
    const info = open[3];
    // CommonMark：反引号围栏的 info string 不能包含反引号
    if (char === '`' && info.includes('`')) return;
    if (/^\s*mermaid\b/i.test(info.trim())) return;
    const openEnd = open[0].length;
    const after = raw.slice(openEnd);
    // 围栏必须换行后才有正文；信息行后直接 EOF 视为空正文的未闭合围栏
    if (after && !after.startsWith('\n')) return;
    const closeRe = new RegExp('^ {0,3}\\' + char + '{' + marker.length + ',}[ \\t]*$');
    const lines = after.split('\n');
    let terminated = false;
    let closeLineOffset = -1;
    let offset = openEnd;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (i > 0 && closeRe.test(line)) {
            terminated = true;
            closeLineOffset = offset;
            break;
        }
        offset += line.length + 1;
    }
    const infoStart = base + indent + marker.length;
    const infoEnd = infoStart + info.length;
    const bodyStart = base + openEnd + (after ? 1 : 0);
    // 闭合行前的换行不属于正文；空正文时 bodyStart === bodyEnd
    const bodyEnd = terminated ? Math.max(bodyStart, base + closeLineOffset - 1) : base + raw.length;
    const lang = info.trim().split(/\s+/)[0] ?? '';
    return {indent, marker, infoStart, infoEnd, bodyStart, bodyEnd, lang, terminated};
}

/**
 * 解析公式块（$$ ... $$）。支持多行（$$ 换行正文换行 $$）与单行（$$公式$$），
 * 未闭合的 $$ 开头块也提供编辑区（预览沿用渲染器的原样输出）。
 */
export function parseMathBlock(raw: string, base: number): MathBlock | undefined {
    if (!raw.startsWith('$$')) return;
    // 单行：$$公式$$（正文不含换行）
    if (raw.length >= 4 && raw.endsWith('$$') && !raw.slice(2, -2).includes('\n')) {
        return {bodyStart: base + 2, bodyEnd: base + raw.length - 2, terminated: true};
    }
    const newline = raw.indexOf('\n');
    if (newline < 0) return;
    const bodyStart = base + newline + 1;
    const rest = raw.slice(newline + 1);
    const close = /\n?\$\$[ \t]*$/.exec(rest);
    if (close) {
        const bodyEnd = bodyStart + rest.length - close[0].length;
        return {bodyStart, bodyEnd: Math.max(bodyStart, bodyEnd), terminated: true};
    }
    return {bodyStart, bodyEnd: base + raw.length, terminated: false};
}
