// AI 消息块菜单：入口复用正文选区和会话归属，按命中对象组装命令。
// 只有复制类父项显式声明默认项；文件导出通过用户选择的位置，不改原始消息。
import {decodeMermaidSource} from '../../core/render/markdown.ts';
import {blobToDataURL, copyImageBlobToClipboard} from '../../core/image-clipboard.ts';
import {fsPathEquals} from '../../core/path-key.ts';
import {aiGridImage, aiTableData, formatAIGrid, type AIBlockGridFormat} from './ai-block-table.ts';
import {aiFenceExtension, aiFenceMenu, aiFenceMarkdown} from './ai-block-fence.ts';
import type {AIWidgetMenuItems} from './ai-widget-menu.ts';

export interface AIBlockFiles {
    root: () => string;
    scratch?: (ext: string, text: string) => unknown;
    open: (name: string, text: string, mode: 'code' | 'table') => void;
}

type BlockContext = {
    target: Element;
    widget: AIWidgetMenuItems | null;
    files?: AIBlockFiles;
    root: string;
    settings: any;
    backend: any;
    flash: (text: string, error?: boolean) => void;
    copy: (text: string, label: string) => unknown;
    quote?: (text: string) => void;
    ask?: (text: string) => void;
};

function outputs(ctx: BlockContext) {
    const backend = ctx.backend;
    const writable = !ctx.settings.readOnlyMode && typeof backend?.SaveFileDialog === 'function';
    const guarded = (run: () => unknown) => async () => {
        try { await run(); }
        catch (error) { ctx.flash('操作失败：' + (error instanceof Error ? error.message : error), true); }
    };
    function save(name: string, get: () => string | Promise<Blob>, binary = false) {
        return guarded(async () => {
            if (ctx.settings.readOnlyMode) throw new Error('当前为只读模式');
            const path = await backend.SaveFileDialog(name);
            if (!path) return;
            const result = await get();
            const data = result instanceof Blob ? await blobToDataURL(result) : result;
            if (ctx.settings.readOnlyMode) throw new Error('当前为只读模式');
            if (binary) await backend.SaveDataURL(path, data);
            else await backend.SaveFileAtomic(path, data, 'lf', name.endsWith('.csv'), 'utf-8');
            ctx.flash('已保存：' + path);
        });
    }
    const image = (get: () => Promise<Blob>) => guarded(async () => {
        const ok = await copyImageBlobToClipboard(await get());
        ctx.flash(ok ? '已复制图片' : '无法写入图片剪贴板', !ok);
    });
    return {guarded, image, save, text: writable && typeof backend.SaveFileAtomic === 'function',
        png: writable && typeof backend.SaveDataURL === 'function'};
}

function tableItems(ctx: BlockContext, table: HTMLTableElement) {
    const out = outputs(ctx);
    const cell = ctx.target.closest<HTMLTableCellElement>('th,td');
    const r = cell?.closest('tr')?.rowIndex ?? -1, c = cell?.cellIndex ?? -1;
    const source = table.dataset.mdTable || '';
    let data: string[][] | undefined;
    const rows = () => data ??= aiTableData(table);
    const markdown = () => decodeMermaidSource(source);
    const format = (kind: AIBlockGridFormat) => kind === 'md' ? markdown() : formatAIGrid(rows(), kind);
    const parts = r >= 0 && c >= 0 ? [
        {label: '单元格', icon: 'copy', get: () => rows()[r][c]},
        {label: '整行', icon: 'list', get: () => formatAIGrid([rows()[r]], 'tsv')},
        {label: '整列', icon: 'view-table', get: () => formatAIGrid(rows().map(row => [row[c] ?? '']), 'tsv')},
    ] : [];
    const quick = parts.map(part => ({label: '复制' + part.label, shortLabel: part.label, icon: part.icon,
        action: out.guarded(() => ctx.copy(part.get(), part.label))}));
    const full = table.closest('.ai-table-wrap')?.querySelector<HTMLButtonElement>('.ai-table-fullscreen-btn');
    if (full) quick.push({label: '全屏查看表格', shortLabel: '全屏', icon: 'expand-diagonal', action: out.guarded(() => full.click())});
    const formats: [AIBlockGridFormat, string][] = [['md','Markdown'], ['tsv','Excel（TSV）'], ['csv','CSV'], ['json','JSON'], ['html','HTML']];
    const items: any[] = quick.length > 1 ? [{row: quick}, {sep: true}] : [...quick];
    items.push({label: '复制表格', icon: 'copy', defaultSubKey: 'ai-table-copy', defaultSub: 'md',
        submenu: formats.map(([key,label]) => ({label, subId: key, action: out.guarded(() => ctx.copy(format(key), '表格'))}))},
        {label: '复制为图片', icon: 'image', action: out.image(() => aiGridImage(rows()))});
    if (out.text) items.push({label: '导出表格', icon: 'export', submenu: formats.map(([key,label]) => ({
        label: label + '…', action: out.save('表格.' + key, () => format(key)),
    }))});
    if (ctx.files) items.push({label: '在标签页中打开', icon: 'layout-dock', action: out.guarded(() =>
        ctx.files!.open('表格.csv', format('csv'), 'table'))});
    if (ctx.quote) items.push({label: '引用到输入框', icon: 'quote', submenu: [
        ...parts.map(part => ({label: part.label === '单元格' ? '当前单元格' : part.label,
            action: out.guarded(() => ctx.quote!(part.get()))})),
        {label: '整个表格', action: out.guarded(() => ctx.quote!(markdown()))},
    ]});
    if (ctx.ask) items.push({label: '在侧边会话中提问', icon: 'sidechat', action: out.guarded(() => ctx.ask!(markdown()))});
    return items;
}

function widgetItems(ctx: BlockContext, widget: AIWidgetMenuItems) {
    const out = outputs(ctx);
    const {node, source, lang} = widget;
    const quick: any[] = [{...widget.copyCode, label: '复制源码', shortLabel: '复制'}];
    if (widget.copyImage) quick.push({...widget.copyImage, shortLabel: '图片'});
    const button = (selector: string, label: string, shortLabel: string, icon: string) => {
        const btn = node.querySelector<HTMLButtonElement>(selector);
        if (btn && !btn.disabled) quick.push({label, shortLabel, icon, action: () => btn.click()});
    };
    if (node.dataset.widgetReady === '1') {
        button('.ai-widget-fullscreen-btn', '全屏查看', '全屏', 'expand-diagonal');
        button('.ai-widget-preview-btn', '三维预览', '预览', 'eye');
    }
    const showing = node.classList.contains('show-src');
    button('.ai-widget-src-btn', showing ? '收起源码' : '查看源码', showing ? '收起' : '源码', 'code');
    const items: any[] = quick.length > 1 ? [{row: quick}] : quick;
    const exporter = node.querySelector<HTMLButtonElement>('.ai-widget-export-btn');
    if (widget.copyImage && !ctx.settings.readOnlyMode) {
        if (exporter && !exporter.disabled) items.push({label: '导出图像…', icon: 'export', action: () => {
            if (!ctx.settings.readOnlyMode) exporter.click();
        }});
        else if (out.png) items.push({label: '导出 PNG…', icon: 'export', action: out.save('图像.png', widget.image, true)});
    }
    const name = '可视化源码.' + aiFenceExtension(lang);
    if (out.text) items.push({label: '保存源文件…', icon: 'save', action: out.save(name, () => source)});
    if (ctx.files) items.push({label: '在标签页中打开源码', icon: 'layout-dock', action: () => ctx.files!.open(name, source, 'code')});
    if (ctx.quote) items.push({label: '引用源码到输入框', icon: 'quote', action: () => ctx.quote!(source)});
    if (ctx.ask) items.push({label: '在侧边会话中提问', icon: 'sidechat', action: () => ctx.ask!(source)});
    return items;
}

export function buildAIBlockMenu(ctx: BlockContext): any[] | null {
    const target = ctx.target;
    if (!target?.closest) return null;
    if (ctx.widget) return widgetItems(ctx, ctx.widget);
    const table = target.closest('.ai-table-wrap')?.querySelector<HTMLTableElement>('table[data-md-table]');
    if (table?.dataset.mdTable) return tableItems(ctx, table);
    const card = target.closest<HTMLElement>('.ai-code-card');
    const code = card?.querySelector?.<HTMLElement>('.ai-code-body pre code');
    if (!card || !code?.textContent?.trim() || card.classList.contains('no-bar')) return null;
    const source = code.textContent;
    const lang = /(?:^|\s)language-([\w+.-]+)/.exec(code.className)?.[1] || '';
    const ext = aiFenceExtension(lang);
    const name = '代码.' + ext;
    const out = outputs(ctx);
    const items = aiFenceMenu({card, code, source, lang, settings: ctx.settings, ...out,
        copy: ctx.copy, flash: ctx.flash, quote: ctx.quote,
        edit: ctx.files ? () => ctx.files!.open(name, source, 'code') : undefined});
    const files = ctx.files;
    if (files?.scratch && !ctx.settings.readOnlyMode && ctx.root && fsPathEquals(files.root(), ctx.root)) {
        items.push({label: '存为临时文件', icon: 'doc', action: out.guarded(() => {
            if (ctx.settings.readOnlyMode) throw new Error('当前为只读模式');
            if (!fsPathEquals(files.root(), ctx.root)) throw new Error('工作区已切换，请重新打开菜单');
            return files.scratch!(ext, source);
        })});
    }
    if (out.text) items.push({label: '另存为文件…', icon: 'save', action: out.save(name, () => source)});
    if (ctx.ask) items.push({label: '在侧边会话中提问', icon: 'sidechat', action: () => ctx.ask!(aiFenceMarkdown(source, lang))});
    return items;
}
