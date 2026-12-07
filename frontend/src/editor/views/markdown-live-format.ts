// 将 markdown-it 的语义投影为可编辑节点，保留每个 Markdown 字符及其顺序。
// 只有能与原文逐字符对齐的块才进入可视编辑，其他块沿用共享预览和源码编辑。
export type LiveMarkdownNode = string | {
    tag: string;
    children: LiveMarkdownNode[];
    inline?: boolean;
    start?: number;
};

type BlockToken = {
    type: string;
    tag: string;
    content: string;
    markup: string;
    map: number[] | null;
    children: BlockToken[] | null;
    attrGet?: (name: string) => string | number | null;
};
export type ParseLiveMarkdown = (source: string) => BlockToken[];

const node = (tag: string, children: LiveMarkdownNode[]) => ({tag, children});
const syntax = (text: string) => node('syntax', [text]);
const markerTags: Record<string, string> = {strong: 'strong', em: 'em', s: 's', a: 'a'};

function codeSpan(src: string, token: BlockToken, offset: number) {
    const {markup, content} = token;
    for (const pad of ['', ' ']) {
        const opening = markup + pad;
        const closing = pad + markup;
        if (src.startsWith(opening + content + closing, offset)) {
            return {length: opening.length + content.length + closing.length,
                value: {...node('code', [syntax(opening), content, syntax(closing)]), inline: true}};
        }
    }
}

// 普通链接目标与可选标题交给 markdown-it 识别。这里仅定位已经识别过的尾部，
// 并保留括号和转义的原始拼写，不使用 href 或重新拼写 URL。
function linkTail(text: string) {
    return /^\]\((?:\\.|<[^>\n]*>|\([^()\n]*\)|[^()<\\\n])*\)/.exec(text)?.[0];
}

function tableCellText(raw: string, offset: number, text: string) {
    const nodes: LiveMarkdownNode[] = [];
    let pos = offset;
    let start = pos;
    for (const char of text) {
        if (char === '|' && raw.startsWith('\\|', pos)) {
            if (start < pos) nodes.push(raw.slice(start, pos));
            nodes.push(syntax('\\'));
            start = ++pos;
        }
        if (!raw.startsWith(char, pos)) return;
        pos += char.length;
    }
    if (start < pos) nodes.push(raw.slice(start, pos));
    return {nodes, end: pos};
}

function inlineNodes(token: BlockToken, tableCell = false): LiveMarkdownNode[] | undefined {
    const {content: raw} = token;
    const children: LiveMarkdownNode[] = [];
    const stack = [{tag: '', children}];
    let offset = 0;
    const push = (value: LiveMarkdownNode) => stack[stack.length - 1].children.push(value);
    for (const part of token.children ?? []) {
        const {type, tag, markup, content} = part;
        if (type === 'text') {
            if (raw.startsWith(content, offset)) {
                if (content) push(content);
                offset += content.length;
            } else {
                const cellText = tableCell && tableCellText(raw, offset, content);
                if (!cellText) return;
                for (const value of cellText.nodes) push(value);
                offset = cellText.end;
            }
        } else if (type === 'code_inline') {
            const code = codeSpan(raw, part, offset);
            if (!code) return;
            push(code.value);
            offset += code.length;
        } else if (tableCell && type === 'html_inline' && /^<br\s*\/?>$/i.test(content) && raw.startsWith(content, offset)) {
            push(syntax(content));
            push(node('br', []));
            offset += content.length;
        } else if (type === 'softbreak' || type === 'hardbreak') {
            const newline = /^(?:[ \t]*|\\)\n/.exec(raw.slice(offset))?.[0];
            if (!newline) return;
            if (type === 'hardbreak') {
                // 和预览一样由 br 换行，源码里的空格、反斜杠及换行用于选区映射。
                push(syntax(newline));
                push(node('br', []));
            } else {
                if (newline.length > 1) push(syntax(newline.slice(0, -1)));
                push('\n');
            }
            offset += newline.length;
        } else if (markerTags[tag] && type.endsWith('_open')) {
            const mark = tag === 'a' ? (markup === 'autolink' ? '<' : markup === 'linkify' ? '' : '[') : markup;
            if (!raw.startsWith(mark, offset)) return;
            const item = {...node(tag, mark ? [syntax(mark)] : []), inline: !!mark};
            push(item);
            stack.push(item);
            offset += mark.length;
        } else if (markerTags[tag] && type.endsWith('_close')) {
            if (stack.length < 2 || stack[stack.length - 1].tag !== tag) return;
            const mark = tag === 'a' ? (markup === 'autolink' ? '>' : markup === 'linkify' ? '' : linkTail(raw.slice(offset))) : markup;
            if (mark === undefined || !raw.startsWith(mark, offset)) return;
            if (mark) push(syntax(mark));
            stack.pop();
            offset += mark.length;
        } else {
            return;
        }
    }
    return offset === raw.length && stack.length === 1 ? children : undefined;
}

export function projectMarkdownLiveCell(raw: string, parseInline: ParseLiveMarkdown) {
    const [inline] = parseInline(raw);
    if (inline?.type !== 'inline' || inline.content !== raw) return;
    const children = inlineNodes(inline, true);
    if (children) return node('span', children);
}

function textBlock(raw: string, block: BlockToken, inline: BlockToken, prefix = 0) {
    if (inline?.type !== 'inline') return;
    if (block.type === 'heading_open' && block.markup.startsWith('#')) {
        prefix = /^ {0,3}#{1,6}(?:[ \t]+|$)/.exec(raw)?.[0].length ?? 0;
    }
    const at = raw.indexOf(inline.content, prefix);
    const children = at < 0 ? undefined : inlineNodes(inline);
    if (!children) return;
    if (at > 0) children.unshift(syntax(raw.slice(0, at)));
    const end = at + inline.content.length;
    if (end < raw.length) children.push(syntax(raw.slice(end)));
    return node(block.tag, children);
}

function flatList(raw: string, tokens: BlockToken[]) {
    const [list, ...tail] = tokens;
    const close = list.tag === 'ol' ? 'ordered_list_close' : 'bullet_list_close';
    if (tail.at(-1)?.type !== close) return;
    const lines = raw.split('\n');
    // 整篇解析的列表 map 可能包含列表后的空行。单块重解析会忽略它们，
    // 但编辑用的 DOM 仍须保留这些字符，供选区映射和保存使用。
    let lastItemLine = lines.length - 1;
    while (lastItemLine >= 0 && /^[ \t]*$/.test(lines[lastItemLine])) lastItemLine--;
    const items = tail.slice(0, -1);
    const children: LiveMarkdownNode[] = [];
    let cursor = 0;
    for (const [index, line] of lines.slice(0, lastItemLine + 1).entries()) {
        const [item, paragraph, inline, closeParagraph, closeItem] = items.slice(cursor, cursor + 5);
        if (item?.type !== 'list_item_open') return;
        const prefix = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/.exec(line)?.[0];
        if (!prefix) return;
        let content: LiveMarkdownNode[];
        if (paragraph?.type === 'list_item_close' && prefix.length === line.length) {
            content = [syntax(prefix), node('br', [])];
            cursor += 2;
        } else {
            if (paragraph?.type !== 'paragraph_open' || closeParagraph?.type !== 'paragraph_close' || closeItem?.type !== 'list_item_close') return;
            const body = textBlock(line, paragraph, inline, prefix.length);
            if (!body) return;
            content = body.children;
            cursor += 5;
        }
        if (index < lastItemLine) content.push(syntax('\n'));
        else if (index < lines.length - 1) content.push(syntax('\n' + lines.slice(index + 1).join('\n')));
        children.push(node('li', content));
    }
    if (cursor !== items.length) return;
    const start = list.attrGet?.('start');
    return {...node(list.tag, children), start: start == null ? undefined : Number(start)};
}

export function projectMarkdownLiveBlock(raw: string, parse: ParseLiveMarkdown): LiveMarkdownNode | undefined {
    if (!raw.trim()) return;
    const tokens = parse(raw);
    const [first, second, third, fourth, fifth] = tokens;
    if (first?.map?.[0] !== 0) return;
    if (first.type === 'bullet_list_open' || first.type === 'ordered_list_open') return flatList(raw, tokens);
    const lines = raw.split('\n').length;
    if (first.map[1] !== lines) return;
    if (tokens.length === 3 && (first.type === 'paragraph_open' || first.type === 'heading_open')) {
        return textBlock(raw, first, second);
    }
    if (lines === 1 && tokens.length === 5 && first.type === 'blockquote_open' &&
        second.type === 'paragraph_open' && fourth.type === 'paragraph_close' && fifth.type === 'blockquote_close') {
        const marker = /^ {0,3}>[ \t]?/.exec(raw)?.[0];
        const content = marker && textBlock(raw, second, third, marker.length);
        if (content) return node('blockquote', [content]);
    }
}
