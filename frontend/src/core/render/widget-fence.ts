// widget-fence.ts：动态模式仅来自明确标记，不从源码内容猜测。
// markdown-it 也会产出未闭合的 fence token；以原文末行和实际消费的内容行数互证。
// 例外是 html / htm：活卡是默认形态（对齐 ZCode / Codex 的内嵌 HTML），static 才是显式退回。
export type WidgetMode = 'static' | 'html' | 'model' | 'echarts' | 'plot' | 'plot3d';
export type FenceMeta = {mode: WidgetMode; closed: boolean; specVersion: 0 | 1; fence?: string};

export function widgetMode(info: string, lang: string): WidgetMode | null {
    const tags = info.trim().toLowerCase().split(/\s+/).slice(1);
    if (tags.includes('no-widget')) return null;
    if (lang === 'html' || lang === 'htm') return liveHtmlMode(tags);
    // plot 只接受声明式数据，默认可交互；宿主按「图表卡片交互」决定是否只画静态图。
    if (lang === 'plot' || lang === 'plot3d') {
        const flags = tags.filter(t => t !== 'kind=chart');
        return tags.length - flags.length <= 1 && (!flags.length || (flags.length === 1 && flags[0] === 'interactive')) ? lang : null;
    }
    if (!tags.some(t => /^(interactive|dynamic|version|mode)(?:=|$)/.test(t))) return 'static';
    const mode = tags.filter(t => t === 'interactive').length;
    const kinds = tags.filter(t => /^kind=(diagram|chart|mockup|card)$/.test(t)).length;
    if (kinds > 1 || kinds + mode !== tags.length) return null;
    return mode === 1 && (lang === 'echarts' || lang === 'model') ? lang : null;
}

// html / htm：无修饰或 interactive → 活卡；static → 纯 CSS 静态卡；kind= 照常识别。
// 认不出的修饰（title="…" 之类）不改变形态——沿用旧行为，照常出卡片；只有已识别的修饰互相冲突
//（static 与 interactive 并存、重复 kind）才判为 null 显示源码。
function liveHtmlMode(tags: string[]): WidgetMode | null {
    const kinds = tags.filter(t => /^kind=(diagram|chart|mockup|card)$/.test(t)).length;
    const modes = tags.filter(t => t === 'static' || t === 'interactive');
    if (kinds > 1 || modes.length > 1) return null;
    return modes[0] === 'static' ? 'static' : 'html';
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
