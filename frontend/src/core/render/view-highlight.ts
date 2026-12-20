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

export default hljs;
