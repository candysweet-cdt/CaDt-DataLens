// 只读查看与 Markdown 共用同一份高亮实例。补齐 common 未带的查看窗语言，
// 让查看窗的高亮独立于 Markdown 模块的加载顺序。
import hljs from 'highlight.js/lib/common';
import dockerfileLang from 'highlight.js/lib/languages/dockerfile';
import powershellLang from 'highlight.js/lib/languages/powershell';
import vimLang from 'highlight.js/lib/languages/vim';
import dosLang from 'highlight.js/lib/languages/dos';

hljs.registerLanguage('dockerfile', dockerfileLang);
hljs.registerLanguage('powershell', powershellLang);
hljs.registerLanguage('vim', vimLang);
hljs.registerLanguage('dos', dosLang);

// CaDt（.cdt）：词表与 Ace 模式（public/vendor/ace/mode-cadt.js，源自语言工程 editor/c0.json）同源。
// 与语言工程 editor/markdown/cadt.js 保持同一套规则；只覆盖围栏 / 只读查看的轻量高亮。
// 语法版本变更时两处一起更新。
function cadtLang(hljs: any) {
    const ident = /[A-Za-z_][A-Za-z_0-9]*/;
    return {
        name: 'CaDt',
        aliases: ['cdt'],
        keywords: {
            $pattern: /[A-Za-z_][A-Za-z_0-9]*/,
            keyword: 'import if else while return match',
            type: 'let var fn struct class enum impl init pub mut int str bool byte void Map Option Result Error',
            literal: 'true false Some None Ok Err',
            built_in: 'print',
            'variable.language': 'self _',
        },
        contains: [
            hljs.C_LINE_COMMENT_MODE,
            {
                // 未闭合字符串：到行尾标非法，下一行恢复
                scope: 'invalid.illegal',
                match: /"(?:[^"\\\n]|\\.)*(?=\n|$)/,
            },
            {
                scope: 'string',
                begin: /"/,
                end: /"/,
                illegal: /\n/,
                contains: [
                    {scope: 'char.escape', begin: /\\(?:["\\nrt])/, relevance: 0},
                    {scope: 'invalid.illegal', begin: /\\./, relevance: 0},
                ],
            },
            {match: [/\bfn\s+/, ident], scope: {1: 'keyword', 2: 'title.function'}},
            {match: [/\b(?:struct|class|enum|impl)\s+/, ident], scope: {1: 'keyword', 2: 'title.class'}},
            {match: [/\.\s*/, ident, /\s*(?=\()/], scope: {1: 'punctuation', 2: 'title.function'}},
            {match: [/\.\s*/, ident], scope: {1: 'punctuation', 2: 'variable'}},
            hljs.C_NUMBER_MODE,
            {
                scope: 'operator',
                begin: /->|=>|==|!=|<=|>=|&&|\|\||[+\-*/%=!<>?]/,
                relevance: 0,
            },
        ],
    };
}
hljs.registerLanguage('cadt', cadtLang);

export default hljs;
