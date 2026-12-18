// widget-fence.ts：动态模式仅来自明确标记，不从源码内容猜测。
// markdown-it 也会产出未闭合的 fence token；以原文末行和实际消费的内容行数互证。
export type WidgetMode = 'static' | 'allocation' | 'model' | 'echarts';
export type FenceMeta = {mode: WidgetMode; closed: boolean; specVersion: 0 | 1; fence?: string};

export function widgetMode(info: string, lang: string): WidgetMode | null {
    const tags = info.trim().toLowerCase().split(/\s+/).slice(1);
    if (tags.includes('no-widget')) return null;
    if (lang !== 'allocation' && !tags.some(t => /^(interactive|dynamic|version|mode)(?:=|$)/.test(t))) return 'static';
    const mode = tags.filter(t => t === 'interactive').length;
    const kinds = tags.filter(t => /^kind=(diagram|chart|mockup|card)$/.test(t)).length;
    if (kinds > 1 || kinds + mode !== tags.length) return null;
    if (lang === 'allocation') return mode === 0 ? 'allocation' : null;
    return mode === 1 && (lang === 'echarts' || lang === 'model') ? lang : null;
}

export function fenceClosed(token: {map?: number[]; markup?: string; content?: string}, source: unknown): boolean {
    if (!token?.map || typeof source !== 'string') return false;
    const [start, end] = token.map;
    const marker = token.markup || '';
    if (marker.length < 3 || end - start < 2) return false;
    // 未闭合时末行仍在 content 中；也挡住缩进过深的伪结束行。
    const content = token.content || '';
    const count = content ? content.split('\n').length - Number(content.endsWith('\n')) : 0;
    if (end - start !== count + 2) return false;
    const line = source.split(/\r\n?|\n/)[end - 1]?.replace(/^(?:[ \t]*>[ \t]?)*[ \t]*/, '').trimEnd();
    return !!line && line.startsWith(marker) && line.split('').every(ch => ch === marker[0]);
}
