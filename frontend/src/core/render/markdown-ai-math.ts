// @ts-check
// AI 回复的公式分隔符与 Markdown 分块。复用现有 KaTeX 渲染器和净化链；
// 普通文档仍走原插件，保留即时编辑的源码映射。
import type {MarkdownIt, StateBlock, StateInline} from 'markdown-it';
import {fenceClosed} from './widget-fence.ts';

type BlockRule = (state: StateBlock, start: number, end: number, silent: boolean) => boolean;

// markdown-it 的 at 会替换整条规则。按名称取回旧函数及其段落终止链，避免依赖插件顺序。
function wrapAIBlock(md: MarkdownIt, name: string, wrap: (original: BlockRule) => BlockRule) {
    const ruler = md.block.ruler;
    const rule = ruler.__rules__.find(r => r.name === name);
    if (!rule) throw new Error('缺少 Markdown 分块规则 ' + name);
    const {fn, alt} = rule;
    const ai = wrap(fn);
    ruler.at(name, (state, ...args) => (state.env?.aiMath ? ai : fn)(state, ...args), {alt});
}

// 跳过 TeX 的双反斜杠、转义美元符。流式回复中不跨空段、代码或下一条公式寻找结束符。
function closingIndex(src: string, start: number, limit: number, close: string): number {
    for (let i = start; i + 1 < limit; i++) {
        if (src.startsWith(close, i)) return i;
        if (src[i] === '`' || src.startsWith('~~~', i) || src.startsWith('\n\n', i)) return -1;
        if (src[i] !== '\\') continue;
        const next = src[++i];
        if (next === '(' || next === '[') return -1;
    }
    return -1;
}

// 插件允许单美元符配到反引号内或下一条公式的开头。明确属于代码或价格的交还正文，
// 其余仍由插件判定，保留它支持的 $`1+1`$ 写法。
function literalDollar({src, pos, posMax}: StateInline): boolean {
    const end = src.indexOf('$', pos + 1);
    if (end < 0 || end >= posMax) return false;
    const body = src.slice(pos + 1, end);
    if (body.includes('`')) return !(body.startsWith('`') && body.endsWith('`') && body.length > 2);
    if (/^\d[\d,.]*\s*\|\s*$/.test(body)) return true;
    return /^\d[\d,.]*[，。；：、\s]/.test(body) && /[\\([{]/.test(src[end + 1]);
}

// 只检查当前路径片段，避免每个公式都重新扫描整段。A:\(x\) 这样的题号仍按公式处理。
function inDrivePath(src: string, pos: number): boolean {
    let colon = pos - 1;
    while (colon > 0 && !/[\s:，。；：]/.test(src[colon])) colon--;
    if (colon < 1 || src[colon] !== ':' || src[colon + 1] !== '\\') return false;
    if (!/[A-Za-z]/.test(src[colon - 1]) || (colon > 1 && /[A-Za-z]/.test(src[colon - 2]))) return false;
    if (colon + 1 < pos) return true;
    const close = closingIndex(src, pos + 2, src.length, src[pos + 1] === '(' ? '\\)' : '\\]');
    return close < 0 || src[close + 2] === '\\';
}

function inlineMath(state: StateInline, silent: boolean): boolean {
    const {src, pos, posMax} = state;
    if ((src[pos] !== '\\' && src[pos] !== '$') || !state.env?.aiMath) return false;
    const open = src.slice(pos, pos + 2);
    if (src[pos] === '$' && open !== '$$') {
        if (!literalDollar(state)) return false;
        if (!silent) state.pending += '$';
        state.pos++;
        return true;
    }
    // 盘符路径中以括号开头的目录名不能丢掉路径分隔符。
    if (/^\\[()[\]]/.test(open) && inDrivePath(src, pos)) {
        if (!silent) state.pending += open;
        state.pos += 2;
        return true;
    }
    if (open !== '\\(' && open !== '\\[' && open !== '$$') return false;
    const close = open === '\\(' ? '\\)' : open === '\\[' ? '\\]' : '$$';
    const end = closingIndex(src, pos + 2, posMax, close);
    const content = end < 0 ? '' : src.slice(pos + 2, end);
    if (!content.trim()) {
        if (open !== '$$') return false;
        // 不交回默认 $$ 规则，它会继续向后找到代码示例内的 $$。
        if (!silent) state.pending += open;
        state.pos += 2;
        return true;
    }
    if (!silent) {
        const token = state.push(open === '\\(' ? 'math_inline' : 'ai_math_display', 'math', 0);
        token.markup = open;
        token.content = content;
    }
    state.pos = end + 2;
    return true;
}

// 默认插件会把没闭合的 $$ 一直读到文末，也可能丢失结束符后的正文。
// 先定位完整公式再消费行，让公式内部行首的 +、- 不会变成 Markdown 列表。
function displayMath(state: StateBlock, start: number, end: number, silent: boolean): boolean {
    const pos = state.bMarks[start] + state.tShift[start];
    const open = state.src.slice(pos, pos + 2);
    if (open !== '\\[' && open !== '$$') return false;
    const close = closingIndex(state.src, pos + 2, state.eMarks[end - 1], open === '$$' ? '$$' : '\\]');
    if (close < 0) return false;
    let last = start;
    while (state.eMarks[last] < close + 2) {
        last++;
        if (state.isEmpty(last) || state.sCount[last] < state.blkIndent) return false;
    }
    const suffix = state.src.slice(close + 2, state.eMarks[last]).trimEnd();
    if (suffix && last === start) return false; // 同行混排由 inlineMath 处理
    const raw = state.getLines(start, last + 1, state.blkIndent, false).trim();
    const content = raw.slice(2, -2 - suffix.length).trim();
    if (!content) return false;
    if (silent) return true;
    state.line = last + 1;
    if (suffix) {
        // 多行公式结尾还有标点或正文，整段按行内语法解析，保留结尾的 Markdown。
        state.push('paragraph_open', 'p', 1).map = [start, state.line];
        const inline = state.push('inline', '', 0);
        inline.map = [start, state.line];
        inline.content = raw;
        inline.children = [];
        state.push('paragraph_close', 'p', -1);
    } else {
        const token = state.push('math_block', 'math', 0);
        token.block = true;
        token.map = [start, state.line];
        token.markup = open;
        token.content = open === '$$' ? content + '\n' : content;
    }
    return true;
}

// 仅在候选表格行内借用 markdown-it 的行内分词跳过代码和转义。
// normalize 已将输入的 NUL 替换为 U+FFFD，因此可用等长 NUL 临时保护公式里的裸竖线。
function maskMathPipes(line: string, state: StateBlock): string {
    if (!line.includes('$') && !line.includes('\\(') && !line.includes('\\[')) return line;
    const parser = state.md.inline;
    const scan = new parser.State(line, state.md, state.env, []);
    let result = '', offset = 0;
    while (scan.pos < scan.posMax) {
        const from = scan.pos;
        parser.skipToken(scan);
        if (scan.pos - from <= 2 || (line[from] !== '$' && line[from] !== '\\')) continue;
        const token = line.slice(from, scan.pos);
        if (!token.includes('|')) continue;
        result += line.slice(offset, from) + token.replace(/(?<!\\)\|/g, '\0');
        offset = scan.pos;
    }
    return offset ? result + line.slice(offset) : line;
}

function mathTable(original: BlockRule): BlockRule {
    return (state, start, end, silent) => {
        if (start + 1 >= end) return false;
        const {src, bMarks, eMarks, tShift, tokens} = state;
        const divider = src.slice(bMarks[start + 1] + tShift[start + 1], eMarks[start + 1]);
        if (!/^[|:\t -]+$/.test(divider) || !divider.includes('-')) return false;
        let offset = 0, masked = '';
        for (let i = start; i < end; i++) {
            if (state.isEmpty(i) || (silent && i !== start)) break;
            const from = bMarks[i] + tShift[i];
            const line = src.slice(from, eMarks[i]);
            if (!line.includes('|') && i !== start + 1) break;
            const next = maskMathPipes(line, state);
            if (next === line) continue;
            masked += src.slice(offset, from) + next;
            offset = eMarks[i];
        }
        if (!offset) return original(state, start, end, silent);
        const first = tokens.length;
        try {
            state.src = masked + src.slice(offset);
            return original(state, start, end, silent);
        } finally {
            state.src = src;
            for (let i = first; i < tokens.length; i++) {
                if (tokens[i].type === 'inline') tokens[i].content = tokens[i].content.replaceAll('\0', '|');
            }
        }
    };
}

export function installAIMath(md: MarkdownIt) {
    // 夹在段落中的显示公式也走插件的 displayMode，但不能在 <p> 里再嵌 <p>。
    const renderDisplay = md.renderer.rules.math_inline_block!;
    md.renderer.rules.ai_math_display = (...args) => renderDisplay(...args)
        .replace(/^<p\b/, '<span').replace(/<\/p>\s*$/, '</span>');
    md.inline.ruler.before('escape', 'ai_math', inlineMath);
    wrapAIBlock(md, 'math_block', () => displayMath);
    wrapAIBlock(md, 'table', mathTable);
    // 只将已闭合的 math 围栏交给 KaTeX。流式半截、tex、latex 仍展示可复制的源码。
    md.core.ruler.after('block', 'ai_math_fence', state => {
        if (!state.env?.aiMath) return;
        for (const token of state.tokens) {
            if (token.type !== 'fence' || token.info.trim() !== 'math') continue;
            const {map, markup, content} = token;
            if (map && content.trim() && fenceClosed({map, markup, content}, state.src)) token.type = 'math_block';
        }
    });
}
