import {readFileSync} from 'node:fs';
import {basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {defineConfig} from 'vite';
import {guardWindowEntries} from './scripts/window-entries.mjs';

import {compileBuiltInThemeCss, legacyThemeMap} from './src/core/theme/theme-model.js';

// 只登记已从主窗口迁出的形态。设置和轻量编辑保留各自原有的装配逻辑。
const windowEntries = [
    ...['preview', 'diff', 'debug-console', 'terminal'].map(mode => ({
        mode, html: fileURLToPath(new URL('./' + mode + '.html', import.meta.url)),
        entry: '/src/shell/windows/entries/' + mode + '-window.ts',
    })),
    {mode: 'monitor', html: fileURLToPath(new URL('./monitor.html', import.meta.url)),
        entry: '/src/monitor-window.ts'},
    {mode: 'light', html: fileURLToPath(new URL('./light-view.html', import.meta.url)),
        entry: '/src/shell/windows/entries/light-view-window.ts'},
    {mode: 'capture', html: fileURLToPath(new URL('./capture.html', import.meta.url)),
        entry: '/src/shell/windows/entries/capture-window.ts'},
];

const themeDefinitions = JSON.parse(readFileSync(new URL('./src/core/theme/themes.json', import.meta.url), 'utf8'));
const builtInThemeCss = compileBuiltInThemeCss(themeDefinitions);
const themeBootstrap = JSON.stringify({defaultTheme: 'dark', legacyThemes: legacyThemeMap(themeDefinitions)});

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
                return html.replace('<!-- shared-theme -->', () => theme)
                    .replace('<!-- shared-app -->', () => body.replaceAll('<img ', '<img loading="lazy" '));
            },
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
    plugins: [guardWindowEntries(windowEntries), settingsEntry(), injectBuiltInThemes(), dropLegacyKatexFonts()],
    build: {
        rollupOptions: {
            input: {
                main: fileURLToPath(new URL('./index.html', import.meta.url)),
                settings: fileURLToPath(new URL('./settings.html', import.meta.url)),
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
