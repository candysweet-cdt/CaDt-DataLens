import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {defineConfig} from 'vite';
import {compileBuiltInThemeCss, legacyThemeMap} from './src/core/theme/theme-model.js';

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
                if (ctx.path !== '/settings.html') return html;
                const source = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
                const theme = source.match(/<script data-boot-theme>[\s\S]*?<\/script>/)?.[0];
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
    plugins: [settingsEntry(), injectBuiltInThemes(), dropLegacyKatexFonts()],
    build: {
        rollupOptions: {
            input: {
                main: fileURLToPath(new URL('./index.html', import.meta.url)),
                settings: fileURLToPath(new URL('./settings.html', import.meta.url)),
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
