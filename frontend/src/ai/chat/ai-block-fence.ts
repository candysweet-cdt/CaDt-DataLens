// 普通代码围栏的本地显示、复制与截图。始终从 code 取纯源码，不取语言栏和行号。
// 显示开关仅作用于命中的卡片，预览随来源会话释放，不改变编辑器全局偏好。
import {renderCodeShot} from '../../core/code-shot.ts';
import {escapeHtml} from '../../core/escape.ts';
import {conversationOverlayHost, ownConversationPreview} from '../../core/conversation/conversation-lifecycle.ts';
import {attachDismissibleLayer, createPreviewLayer, IconButton} from '../../core/ui/public.ts';

const aliases = new Map(Object.entries({
    python: 'py', python3: 'py', py3: 'py', javascript: 'js', typescript: 'ts', jsx: 'jsx', tsx: 'tsx',
    'c++': 'cpp', 'c#': 'cs', csharp: 'cs', bash: 'sh', shell: 'sh', zsh: 'sh', powershell: 'ps1', pwsh: 'ps1',
    rust: 'rs', golang: 'go', ruby: 'rb', kotlin: 'kt', markdown: 'md', mermaid: 'mmd', dockerfile: 'dockerfile',
    mysql: 'sql', postgresql: 'sql', sqlite: 'sql', latex: 'tex', echarts: 'json', chart: 'json', wordcloud: 'json',
    layout: 'json', graph: 'json', plot: 'json', plot3d: 'json', model: 'json', gallery: 'md', plain: 'txt', text: 'txt', plaintext: 'txt',
}));
const known = new Set('c h cpp hpp cs java py js ts mjs cjs css scss less html xml svg php go swift dart rs kt rb lua r pl vue svelte sh ps1 sql json jsonl jsonc yaml yml toml ini conf md csv tsv diff patch tex mmd graphql proto'.split(' '));
export function aiFenceExtension(language: string) {
    const key = language.trim().toLowerCase();
    return aliases.get(key) || (known.has(key) ? key : 'txt');
}

export function aiFenceMarkdown(source: string, language: string) {
    let size = 3;
    for (const match of source.matchAll(/`{3,}/g)) size = Math.max(size, match[0].length + 1);
    const fence = '`'.repeat(size);
    return `${fence}${language}\n${source}\n${fence}`;
}

type Fence = {
    card: HTMLElement; code: HTMLElement; source: string; lang: string; settings: any;
    copy: (text: string, label: string) => unknown;
    flash: (message: string, error?: boolean) => void;
    quote?: (text: string) => void;
    edit?: () => void;
    guarded: (action: () => unknown) => () => Promise<void>;
    image: (get: () => Promise<Blob>) => () => Promise<void>;
    save: (name: string, get: () => Promise<Blob>, binary: boolean) => () => Promise<void>;
    png: boolean;
};

// 只把文本及其颜色带到富文本剪贴板。高亮节点上的属性、链接和 HTML 均不透传。
async function richCopy(ctx: Fence) {
    const walker = document.createTreeWalker(ctx.code, NodeFilter.SHOW_TEXT);
    const spans: string[] = [];
    while (walker.nextNode()) {
        const text = walker.currentNode;
        const color = getComputedStyle(text.parentElement!).color;
        spans.push(`<span style="color:${color}">${escapeHtml(text.textContent || '')}</span>`);
    }
    const background = getComputedStyle(ctx.card).getPropertyValue('--bg').trim();
    const bg = /^#[0-9a-f]{3,8}$/i.test(background) ? `background:${background};` : '';
    const html = `<pre style="${bg}font-family:monospace;white-space:pre">${spans.join('')}</pre>`;
    await navigator.clipboard.write([new ClipboardItem({
        'text/plain': new Blob([ctx.source], {type: 'text/plain'}),
        'text/html': new Blob([html], {type: 'text/html'}),
    })]);
    ctx.flash('已复制富文本');
}

function openFence(ctx: Fence) {
    const host = conversationOverlayHost(ctx.card) || document.body;
    const {layer,head} = createPreviewLayer(host,'代码全屏查看',ctx.lang || '代码');
    layer.classList.add('ai-fence-view');
    const copy = IconButton({icon: 'copy', accessibleName: '复制代码', appearance: 'plain'});
    const exit = IconButton({icon: 'close', accessibleName: '关闭代码全屏', appearance: 'plain', className: 'ai-table-fullscreen-close'});
    head.append(copy, exit);
    const stage = document.createElement('div');
    stage.className = 'ai-md ai-fence-stage';
    const body = ctx.card.querySelector('.ai-code-body')!.cloneNode(true) as HTMLElement;
    stage.append(body);
    layer.append(stage);
    const previous = document.activeElement as HTMLElement | null;
    const abort = new AbortController();
    function close() {
        abort.abort();
        release();
        layer.remove();
        if (previous?.isConnected) previous.focus({preventScroll: true});
    }
    const release = ownConversationPreview(host, close);
    host.append(layer);
    attachDismissibleLayer({id: 'ai-fence-view', kind: 'lightbox', element: layer, close}, abort.signal);
    exit.addEventListener('click', close);
    copy.addEventListener('click', () => ctx.copy(ctx.source, '代码'));
    exit.focus({preventScroll: true});
}

// 换行时独立的数字栏会和正文错位。按需把高亮文本分成逻辑行，行号用 CSS 计数器，
// 行间仍保留真实换行，工具条复制、选区与再次右键取到的 textContent 均不变。
function prepareLines(code: HTMLElement) {
    if (code.classList.contains('ai-fence-lines')) return;
    const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
    const fragment = document.createDocumentFragment();
    const nextLine = () => {
        const line = document.createElement('span');
        line.className = 'ai-fence-line';
        fragment.append(line);
        return line;
    };
    let line = nextLine();
    while (walker.nextNode()) {
        const node = walker.currentNode;
        const parts = (node.textContent || '').split('\n');
        parts.forEach((part, i) => {
            if (i) { fragment.append('\n'); line = nextLine(); }
            if (!part) return;
            let item: Node = document.createTextNode(part);
            for (let el = node.parentElement; el && el !== code; el = el.parentElement) {
                const span = document.createElement('span');
                span.className = el.className;
                span.append(item);
                item = span;
            }
            line.append(item);
        });
    }
    code.replaceChildren(fragment);
    code.classList.add('ai-fence-lines');
    code.removeAttribute('data-ai-highlight');
}

function fenceSwitches(ctx: Fence) {
    const body = ctx.card.querySelector<HTMLElement>('.ai-code-body')!;
    const gutter = body.querySelector<HTMLElement>('.md-code-gutter');
    const numbered = () => body.classList.contains('ai-fence-numbered') || !!(gutter && !gutter.hidden);
    const wrap = () => body.classList.contains('ai-fence-wrap');
    const change = (numbers: boolean, wrapped: boolean) => {
        if (numbers) prepareLines(ctx.code);
        if (gutter) gutter.hidden = true;
        body.classList.toggle('ai-fence-numbered', numbers);
        body.classList.toggle('ai-fence-wrap', wrapped);
    };
    return {numbered, menu: [
        {label: '自动换行', toggleInPlace: true, get checked() { return wrap(); }, action: () => change(numbered(), !wrap())},
        {label: '显示行号', toggleInPlace: true, get checked() { return numbered(); }, action: () => change(!numbered(), wrap())},
    ]};
}

export function aiFenceMenu(ctx: Fence): any[] {
    const {source, lang, card, copy, settings} = ctx;
    const quick: any[] = [{label: '复制代码', shortLabel: '复制', icon: 'copy', action: () => copy(source, '代码')}];
    if (ctx.quote) quick.push({label: '引用代码', shortLabel: '引用', icon: 'quote', action: () => ctx.quote!(source)});
    quick.push({label: '全屏查看代码', shortLabel: '全屏', icon: 'expand-diagonal', action: () => openFence(ctx)});
    if (ctx.edit) quick.push({label: settings.readOnlyMode ? '打开查看' : '打开编辑', shortLabel: settings.readOnlyMode ? '查看' : '编辑', icon: 'layout-dock', action: ctx.edit});
    const switches = fenceSwitches(ctx);
    const title = () => card.dataset.shotTitle === undefined ? !!settings.codeShotTitle : card.dataset.shotTitle === '1';
    const shot = async () => {
        const lines = source.split('\n');
        return await renderCodeShot({ace: {session: {getLength: () => lines.length, getLine: (i: number) => lines[i].replace(/\t/g, '    ')}},
            name: lang || '代码', rangeLabel: `${lines.length} 行`, lineNumbers: switches.numbered(), title: title(),
            scale: settings.codeShotScale, radius: settings.codeShotRadius}) as Blob;
    };
    const rich = typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard?.write === 'function';
    return [{row: quick}, {sep: true},
        {label: '复制为', icon: 'copy', defaultSubKey: 'ai-fence-copy', defaultSub: 'plain', submenu: [
            {label: '纯代码', subId: 'plain', action: quick[0].action},
            {label: 'Markdown 围栏', subId: 'md', action: () => copy(aiFenceMarkdown(source, lang), 'Markdown 围栏')},
            ...(rich ? [{label: '富文本', subId: 'rich', action: ctx.guarded(() => richCopy(ctx))}] : []),
        ]},
        {label: '代码截图', icon: 'camera', defaultSubKey: 'ai-fence-shot', defaultSub: 'copy', submenu: [
            {label: '带标题', toggleInPlace: true, get checked() { return title(); }, action: () => { card.dataset.shotTitle = title() ? '0' : '1'; }},
            {sep: true}, {label: '复制为图片', icon: 'copy', subId: 'copy', action: ctx.image(shot)},
            ...(ctx.png ? [{label: '导出 PNG…', icon: 'save', action: ctx.save('代码.png', shot, true)}] : []),
        ]}, ...switches.menu];
}
