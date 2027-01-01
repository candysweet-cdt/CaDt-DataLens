// ai-request-sources.ts：投影来源仅按请求对象弱关联，不写入会话、插件载荷或 IPC 字段。
// 钩子之前冻结一次关联；处理钩子输出时只允许收紧保护、修改现存清单中的媒体下标。
import {isRealUserTurn} from './ai-context-slim.ts';

export type ComposerManifestSpan = {start: number; length: number};
type Picture = {mime: string; data: string};
type Manifest = {span: ComposerManifestSpan; pictures?: Picture[]};
type Source = {l1: boolean; cross: boolean; manifests?: Manifest[]};
const sources = new WeakMap<object, Source>();

/** 原消息身份而不是内容相等；自动附图与通知不应挤掉用户输入，工具续轮保留同轮插话。 */
export function requestSourceTargets(history: any[], limit: number) {
    const targets = new Set<object>();
    let fallback;
    for (let i = limit - 1; i >= 0; i--) {
        const m = history[i];
        if (m?.role !== 'user' || m.systemNote) continue;
        if (m.steer) targets.add(m);
        else if (isRealUserTurn(m)) {
            targets.add(m);
            return targets;
        } else fallback ??= m;
    }
    if (fallback) targets.add(fallback);
    return targets;
}

export function rememberRequestSource(item: any, original: any, targets: Set<object>, span?: ComposerManifestSpan) {
    // 字符串不可变；不能只留插件可以原地修改的 images 数组或元素引用。
    const pictures = span && item.images?.map((p: Picture) => ({mime: p.mime, data: p.data}));
    const manifests = span && pictures?.length ? [{span, pictures}] : undefined;
    sources.set(item, {l1: targets.has(original), cross: original?.crossSession?.privacyOrigin === true, manifests});
}

const OPEN = '<composer_refs v="1">';
const CLOSE = '</composer_refs>';
function blocks(text: string) {
    const spans: ComposerManifestSpan[] = [];
    let at = 0;
    while ((at = text.indexOf(OPEN, at)) >= 0) {
        const end = text.indexOf(CLOSE, at + OPEN.length);
        if (end < 0) break;
        spans.push({start: at, length: end + CLOSE.length - at});
        at = end + CLOSE.length;
    }
    return spans;
}

/** 换号二次过网关也只看上一跳的副本，绝不把脱敏前字符串或已移除的媒体带到下一跳。 */
export function rememberRequestOutput(item: any, source: Source | undefined, previous: string) {
    if (!source) return;
    const next: Source = {l1: source.l1, cross: source.cross};
    if (source.manifests?.length && Array.isArray(item.images) && item.images.length && typeof item.content === 'string') {
        const pictures = item.images.map((p: Picture) => ({mime: p?.mime, data: p?.data}));
        const old = blocks(previous), spans = blocks(item.content);
        next.manifests = source.manifests.flatMap(({span}) => {
            const rank = old.findIndex(s => s.start === span.start);
            return spans[rank] ? [{span: spans[rank], pictures}] : [];
        });
    }
    sources.set(item, next);
}

type Snapshot = {role: string; content: string; source?: Source; thinking?: string; args?: string[]};
function unchanged(m: any, snap: Snapshot) {
    return m.role === snap.role && m.content === snap.content && m.thinking === snap.thinking &&
        (m.toolCalls?.length || 0) === (snap.args?.length || 0) &&
        (!snap.args || snap.args.every((value, i) => m.toolCalls[i]?.arguments === value));
}

/** 仅钩子这一小段持有投影文本；跨轮没有以内容为键的全局缓存。 */
export function captureRequestSources(messages: any[]) {
    const byObject = new Map<object, Snapshot>();
    const byText = new Map<string, Snapshot[]>();
    const manifests = new Map<string, Manifest[]>();
    const literals = new Set<string>();
    let l1 = false, cross = false;
    for (const m of messages) {
        if (!m || typeof m !== 'object') continue;
        const source = sources.get(m);
        const snap: Snapshot = {role: m.role, content: m.content, source, thinking: m.thinking,
            args: Array.isArray(m.toolCalls) ? m.toolCalls.map((tc: any) => tc?.arguments) : undefined};
        byObject.set(m, snap);
        const same = byText.get(m.content) || [];
        same.push(snap);
        byText.set(m.content, same);
        if (typeof m.content === 'string' && m.content.includes(OPEN)) {
            for (const span of blocks(m.content)) {
                if (!source?.manifests?.some(entry => entry.span.start === span.start)) {
                    literals.add(m.content.slice(span.start, span.start + span.length));
                }
            }
        }
        if (!source) continue;
        l1 ||= source.l1;
        cross ||= source.cross;
        for (const entry of source.manifests || []) {
            const {start, length} = entry.span;
            const block = m.content.slice(start, start + length);
            const matches = manifests.get(block) || [];
            matches.push(entry);
            manifests.set(block, matches);
        }
    }
    return {l1, cross, media: manifests.size > 0, resolve(m: any) {
        const own = byObject.get(m);
        if (own && unchanged(m, own)) return own.source;
        const candidates = (byText.get(m.content) || []).filter(snap => unchanged(m, snap));
        if (candidates.length === 1 && !own) return candidates[0].source;
        // 同文副本无法区分来源，隐私取并集；无法证明的媒体归属不能按下标猜测。
        const source: Source = {
            l1: !!own?.source?.l1 || (candidates.length ? candidates.some(s => s.source?.l1) : l1),
            cross: !!own?.source?.cross || (candidates.length ? candidates.some(s => s.source?.cross) : cross),
        };
        if (!manifests.size || typeof m.content !== 'string') return source;
        // 仅原样保留的唯一清单允许重映射。钩子连 ID 等字段也改写时只降级，不建立新关联。
        source.manifests = blocks(m.content).flatMap(span => {
            const block = m.content.slice(span.start, span.start + span.length);
            const matches = manifests.get(block);
            if (!matches && literals.has(block)) return [];
            const pictures = matches?.length === 1 && !literals.has(block) && m.role === 'user'
                ? matches[0].pictures : undefined;
            return [{span, pictures}];
        });
        return source;
    }};
}

export type RequestSourceMap = ReturnType<typeof captureRequestSources>;

function imageIndex(before: Picture[], after: Picture[], index: number) {
    const p = before[index];
    if (!p?.data) return -1;
    const same = (q: Picture) => q?.data === p.data && q.mime === p.mime;
    // 独立截图可能与普通图片同字节。未移动可保留，发生变化时必须唯一匹配。
    if (same(after[index]) && before.length === after.length &&
        before.every((v, i) => v.data === after[i]?.data && v.mime === after[i]?.mime)) return index;
    const pos = after.findIndex(same);
    if (pos < 0 || before.filter(same).length !== 1 || after.filter(same).length !== 1) return -1;
    return pos;
}

/** 只改已经存在的受控行，绝不从历史重建 ID、附件正文或媒体。先完成此步，再让网关扫描全文。 */
export function remapRequestImages(m: any, source: Source | undefined, omit: boolean): string {
    let text = m.content;
    if (!source?.manifests?.length || typeof text !== 'string') return text;
    const after = !omit && Array.isArray(m.images) ? m.images : [];
    for (const {span, pictures} of [...source.manifests].reverse()) {
        const {start, length} = span;
        const block: string = text.slice(start, start + length);
        const next = block.replace(/(<image ref="[^"\n]+" )index="(\d+)"\/>/g, (_, prefix, index) => {
            const pos = imageIndex(pictures || [], after, Number(index) - 1);
            return prefix + (pos < 0 ? 'available="false"/>' : `index="${pos + 1}"/>`);
        });
        if (next !== block) text = text.slice(0, start) + next + text.slice(start + length);
    }
    return text;
}
