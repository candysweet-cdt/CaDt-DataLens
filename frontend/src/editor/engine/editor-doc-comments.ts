// editor-doc-comments.ts：把 `///` 行注释提升为文档注释 token（C# / C++ 的文档注释写法）。
//
// 新版 JetBrains 把注释分成两档：普通注释（深 #7a7e85 / 浅 #8c8c8c + 斜体）与**文档注释**
// （深 #5f826b 墨绿 / 浅 #8c8c8c）。Ace 只用 `/** … */` 触发 `comment.doc`，`///` 一律退化成
// 普通 `comment`——C# 的 `/// <summary>` 于是被画成灰色，和 IDE 对不上。
//
// 这里在 token 层补一刀：整行以 `///` 开头（且不是 `////` 普通注释）时，把该行的 comment token
// 改写成 `comment.doc`。只对确实把 `///` 当文档注释的模式启用（C#、C/C++），避免 Java 那种
// `///` 仍是普通注释的语言被误染。

export type DocToken = {type: string; value: string};

/** 这些模式里 `///` 是文档注释；其余语言各自不同（Java 只认 `/**`），不在此列。 */
const MODES = new Set(['ace/mode/csharp', 'ace/mode/c_cpp']);

/** `///` 开头、且第 4 个字符不是 `/`（`////` 在 C# 里是普通注释）。 */
export function isSlashDocLine(line: string): boolean {
    const text = String(line == null ? '' : line).replace(/^\s+/, '');
    if (!text.startsWith('///')) return false;
    return !text.startsWith('////');
}

/** 把一行里的注释 token 改写成 `comment.doc`。纯函数，不改写入参。 */
export function retagSlashDocTokens(tokens: DocToken[]): DocToken[] {
    return tokens.map((token) => (token.type.startsWith('comment') && token.type !== 'comment.doc'
        ? {type: 'comment.doc', value: token.value}
        : {type: token.type, value: token.value}));
}

/** 挂到 Ace 会话：与其它 token 层同一个入口，只对白名单模式 + `///` 行生效。幂等。 */
export function hookSlashDocComments(ace: any) {
    const session = ace && ace.session;
    if (!session || session._slashDocHooked) return;
    if (typeof session.getTokens !== 'function' || typeof session.getLine !== 'function') return;
    session._slashDocHooked = true;
    const original = session.getTokens.bind(session);
    session.getTokens = function (row: number) {
        const tokens = original(row);
        if (!tokens || !tokens.length) return tokens;
        let mode = '';
        try {
            mode = String(session.getMode().$id || '');
        } catch (e: any) {
            return tokens;
        }
        if (!MODES.has(mode)) return tokens;
        let line = '';
        try {
            line = String(session.getLine(row) || '');
        } catch (e: any) {
            // 忽略原因：取不到行文本时这一行按普通注释渲染，下一次编辑/滚动会重算
            return tokens;
        }
        if (!isSlashDocLine(line)) return tokens;
        if (tokens._docTags) return tokens._docTags;
        const raw = tokens._docRaw || (tokens._docRaw = tokens.slice());
        const tagged = retagSlashDocTokens(raw);
        tokens._docTags = tagged;
        return tagged;
    };
    // 同其它 token 层：挂上包装后强制重排一次，否则已渲染的行还留着旧 token
    try {
        if (MODES.has(String(session.getMode().$id || ''))
            && session.bgTokenizer && typeof session.bgTokenizer.start === 'function') {
            session.bgTokenizer.start(0);
        }
    } catch (e: any) {
        // 忽略原因：重排失败只会让首屏沿用旧 token，下一次编辑/滚动自愈
    }
}
