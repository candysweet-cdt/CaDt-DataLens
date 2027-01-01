import {readFileSync} from 'node:fs';
import {basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {defineConfig} from 'vite';
import {guardWindowEntries} from './scripts/window-entries.mjs';
import {expandStaticIcons} from './scripts/static-icons.ts';

import {compileBuiltInThemeCss, legacyThemeMap, UI_THEME_VARS} from './src/core/theme/theme-model.js';

// 只登记已从主窗口迁出的形态。设置和轻量编辑保留各自原有的装配逻辑。
const windowEntries = [
    ...['preview', 'diff', 'debug-console', 'terminal'].map(mode => ({
        mode, html: fileURLToPath(new URL('./' + mode + '.html', import.meta.url)),
        entry: '/src/shell/windows/entries/' + mode + '-window.ts',
    })),
    {mode: 'monitor', html: fileURLToPath(new URL('./monitor.html', import.meta.url)),
        entry: '/src/monitor-window.ts'},
    {mode: 'memo', html: fileURLToPath(new URL('./memo.html', import.meta.url)),
        entry: '/src/bridge/memo/memo-window.ts'},
    {mode: 'light', html: fileURLToPath(new URL('./light-view.html', import.meta.url)),
        entry: '/src/shell/windows/entries/light-view-window.ts'},
    {mode: 'capture', html: fileURLToPath(new URL('./capture.html', import.meta.url)),
        entry: '/src/shell/windows/entries/capture-window.ts'},
    {mode: 'pin', html: fileURLToPath(new URL('./pin.html', import.meta.url)),
        entry: '/src/shell/windows/entries/pin-window.ts'},
    {mode: 'ocr', html: fileURLToPath(new URL('./ocr.html', import.meta.url)),
        entry: '/src/shell/windows/entries/ocr-window.ts'},
];

const themeDefinitions = JSON.parse(readFileSync(new URL('./src/core/theme/themes.json', import.meta.url), 'utf8'));
const builtInThemeCss = compileBuiltInThemeCss(themeDefinitions);
const themeBootstrap = JSON.stringify({
    defaultTheme: 'dark',
    legacyThemes: legacyThemeMap(themeDefinitions),
    uiThemes: themeDefinitions.uiThemes.map((theme) => theme.id),
    uiVars: UI_THEME_VARS,
});

// 两个设置入口都在正文之前插入主题骨架，不依赖运行时组件或额外请求。
function withSettingsStart(html) {
    const shell = readFileSync(new URL('./src/settings/runtime/settings-start.html', import.meta.url), 'utf8');
    return html.replace('<!-- settings-start -->', () => shell);
}

// 两个入口共用一份静态控件和挂载点。设置窗在构建期取正文，跳过主窗的
// JSONEditor / Ace / xterm 同步脚本、启动闪屏和 5 秒强制显示主界面的计时器。
function settingsEntry() {
    return {
        name: 'cadt-settings-entry',
        transformIndexHtml: {
            order: 'pre',
            handler(html, ctx) {
                const settings = ctx.path === '/settings.html';
                if (!settings && !windowEntries.some(w => ctx.filename === w.html || ctx.path === '/' + basename(w.html))) return html;
                const source = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
                const theme = source.match(/<script data-boot-theme>[\s\S]*?<\/script>/)?.[0];
                if (!theme) throw new Error('找不到共用主题引导脚本');
                if (!settings) return html.replace('<!-- shared-theme -->', () => theme);
                const body = source.match(/<!-- shared-app-start -->([\s\S]*?)<!-- shared-app-end -->/)?.[1];
                if (!theme || !body) throw new Error('找不到设置窗共用的主题或应用正文');
                return withSettingsStart(html).replace('<!-- shared-theme -->', () => theme)
                    .replace('<!-- shared-app -->', () => body.replaceAll('<img ', '<img loading="lazy" '));
            },
        },
    };
}

// 独立设置候选：只从 index.html 抽取主题引导与 #dialog-mask 对话框族（不注入 shared-app 整页正文）。
function settingsStandaloneEntry() {
    return {
        name: 'cadt-settings-standalone',
        transformIndexHtml: {
            order: 'pre',
            handler(html, ctx) {
                if (ctx.path !== '/settings-standalone.html') return html;
                const source = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
                const theme = source.match(/<script data-boot-theme>[\s\S]*?<\/script>/)?.[0];
                if (!theme) throw new Error('找不到共用主题引导脚本');
                const start = source.indexOf('<div id="dialog-mask"');
                if (start < 0) throw new Error('找不到设置对话框族');
                let depth = 0, end = -1;
                const re = /<\/?div\b[^>]*>/g;
                re.lastIndex = start;
                for (let m = re.exec(source); m; m = re.exec(source)) {
                    depth += m[0].startsWith('</') ? -1 : 1;
                    if (depth === 0) { end = m.index + m[0].length; break; }
                }
                if (end < 0) throw new Error('设置对话框族边界不完整');
                const body = source.slice(start, end);
                return withSettingsStart(html).replace('<!-- shared-theme -->', () => theme)
                    .replace('<!-- settings-modal -->', () => body.replaceAll('<img ', '<img loading="lazy" '));
            },
        },
    };
}

// 设置页仍在正文就绪后异步装配，但解析 head 时即可并行加载主模块及其静态依赖。
// 仅预取启动需要的模块，不递归进入 AI 等懒加载分支。
function preloadSettingsEntry() {
    return {
        name: 'cadt-preload-settings',
        apply: 'build',
        transformIndexHtml(html, ctx) {
            if (ctx.path !== '/settings.html' || !ctx.bundle) return html;
            const main = Object.values(ctx.bundle).find(chunk =>
                chunk.type === 'chunk' && Object.keys(chunk.modules).some(id => id.replaceAll('\\', '/').endsWith('/src/main.ts')));
            if (!main) return html;
            const files = new Set([main.fileName, ...main.imports]);
            return [...files].filter(file => ctx.bundle[file]?.type === 'chunk').map(file => ({
                tag: 'link', injectTo: 'head-prepend',
                attrs: {rel: 'modulepreload', crossorigin: '', href: '/' + file},
            }));
        },
    };
}

function injectBuiltInThemes() {
    return {
        name: 'cadt-built-in-themes',
        transformIndexHtml(html) {
            return html
                .replace('<head>', `<head>\n    <script>window.__CADT_THEME_BOOTSTRAP__=${themeBootstrap};</script>`)
                .replace('</head>', `    <style data-builtin-themes>\n${builtInThemeCss}    </style>\n</head>`);
        },
    };
}

// WebView2（Chromium）只需 woff2：把 KaTeX 自带的 woff/ttf 副本从产物里丢掉，
// 同时改写 CSS 里的 @font-face src，避免残留 404 请求。省约 800 KB 内嵌体积。
const katexLegacyFont = /^assets\/KaTeX[^/]*\.(?:ttf|woff)$/i;

function dropLegacyKatexFonts() {
    return {
        name: 'cadt-drop-legacy-katex-fonts',
        generateBundle(_options, bundle) {
            for (const [key, asset] of Object.entries(bundle)) {
                if (asset.type !== 'asset' || !key.endsWith('.css')) continue;
                const css = typeof asset.source === 'string'
                    ? asset.source
                    : Buffer.from(asset.source).toString('utf8');
                asset.source = css
                    .replace(/,\s*url\([^)]*\.woff\)\s*format\((["'])woff\1\)/gi, '')
                    .replace(/,\s*url\([^)]*\.ttf\)\s*format\((["'])truetype\1\)/gi, '');
            }
            for (const key of Object.keys(bundle)) {
                if (katexLegacyFont.test(key)) delete bundle[key];
            }
        },
    };
}

export default defineConfig({
    plugins: [
        guardWindowEntries(windowEntries), settingsEntry(), settingsStandaloneEntry(),
        // 两个设置入口均从原始 index.html 抽取片段，必须在它们之后展开图标。
        {name: 'cadt-static-icons', transformIndexHtml: {order: 'pre', handler: expandStaticIcons}},
        preloadSettingsEntry(), injectBuiltInThemes(), dropLegacyKatexFonts(),
    ],
    build: {
        rollupOptions: {
            input: {
                main: fileURLToPath(new URL('./index.html', import.meta.url)),
                settings: fileURLToPath(new URL('./settings.html', import.meta.url)),
                settingsStandalone: fileURLToPath(new URL('./settings-standalone.html', import.meta.url)),
                ...Object.fromEntries(windowEntries.map(w => [w.mode, w.html])),
                lightEdit: fileURLToPath(new URL('./light-edit.html', import.meta.url)),
            },
        },
    },
    resolve: {
        alias: [{
            find: /^highlight\.js\/lib\/common$/,
            replacement: fileURLToPath(new URL('./node_modules/highlight.js/es/common.js', import.meta.url)),
        }],
    },
});
