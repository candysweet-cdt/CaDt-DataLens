// test/_helpers/source-normalize.mjs：给「按代码形状断言接线」的源码守卫用的类型擦除器。
//
// 背景（2026-12 ai-panel.js → ai-panel.ts）：ai-panel 是最后一个迁 .ts 的前端源码文件，
// 迁移时给参数补了 `: any` / `: any[]`、给端口加了 `as any` 断言、给可空链加了 `!`。
// 这些是**类型层的噪声**，但一百多个守卫是拿正则读源码文本的，`(sessionId)` 变成
// `(sessionId: any)` 就会让「接线还在」的断言误报成「功能没了」。
//
// 用法：读源码后过一道 stripTypes()，守卫就能继续按迁移前的形状匹配，不必把每条正则
// 都改成「容忍类型标注」（那样每条断言都要维护一份类型语法）。
// **只抹类型语法，不抹任何运行时代码**——抹不干净的地方宁可留着让断言失败。
const PARAM_TYPE = /([A-Za-z_$][\w$]*)\s*\??:\s*any(\[\])?(?=\s*[,)=])/g;
const OPTIONAL_PARAM = /([A-Za-z_$][\w$]*)\?(?=\s*[,)])/g;
const PAREN_CAST = /\(([^()]*?)\s+as\s+[A-Za-z_$][\w$.]*(?:<[^<>]*>)?(?:\[\])?\)/g;
// 括号里带内层调用时 PAREN_CAST 匹配不到（如 `(compactRun().buffer as string)`），去掉断言本身留括号
const BARE_CAST = /\s+as\s+[A-Za-z_$][\w$.]*(?:<[^<>]*>)?(?:\[\])?(?=\s*[)])/g;
const NON_NULL = /\)!(?=[.[])/g;
// 语句级标注（`let cfg: any;` / `let n: any = 0`）与值位置断言（`f(x) as any,`）
const STMT_TYPE = /([A-Za-z_$][\w$]*)\s*:\s*any(\[\])?(?=\s*[;=])/g;
const VALUE_CAST = /\s+as\s+any(?=\s*[,}])/g;
// `(foo.bar)(x)`（断言被剥掉后残留的括号）→ `foo.bar(x)`
const REDUNDANT_PAREN = /\(([A-Za-z_$][\w$.]*)\)\(/g;

// ---- 2026-12 补：迁 .ts 时除了 `: any` 还会出现「具体类型」，上面几条只认识 any，会漏 ----
// `catch (e: unknown)` 收窄出来的异常变量（strict 下 catch 绑定就是 unknown）
const UNKNOWN_PARAM = /([A-Za-z_$][\w$]*)\s*\??:\s*(?:unknown|never)(?=\s*[,)=])/g;
// 裸的对象类型断言：`const coded = e as {code?: string};`（含 `;` 的话会干扰「截到第一个 }; 」的取函数体逻辑）
const AS_OBJECT_CAST = /\s+as\s*\{[^{}]*\}(?=\s*[;,)}\]])/g;
// 裸的具名类型断言落在语句边界：`const x = value as SomeType;`
const AS_STMT_CAST = /\s+as\s+[A-Za-z_$][\w$.]*(?:<[^<>]*>)?(?:\[\])?(?=\s*[;,])/g;
// 具名返回类型：`function errText(e): string {`（只认 `{` 前，避免碰箭头函数与三元）
const RET_TYPE = /\)\s*:\s*[A-Za-z_$][\w$.]*(?:<[^<>]*>)?(?:\[\])?(?=\s*\{)/g;
// 端口转发的类型查询（`...args: Parameters<typeof fn>`）——收敛 as any 后大量出现，
// 擦成 `...args` 才能让「接线形状」断言按迁移前的样子匹配
const PARAMS_OF = /:\s*(?:Parameters|ReturnType)<typeof\s+[A-Za-z_$][\w$.]*>(?=\s*[,)=])/g;
// 具名 interface / type 声明整块（组合根新增 AIPanelOptions 这类命名契约后，块体会残留在源码断言里）
const IFACE_BLOCK = /^(?:export\s+)?interface\s+[\w$]+[^{]*\{[\s\S]*?^\}\s*$/gm;
const TYPE_ALIAS = /^(?:export\s+)?type\s+[\w$]+(?:<[^<>]*>)?\s*=[\s\S]*?;\s*$/gm;

/** 去掉只对类型门有意义的 TS 语法（参数类型 / 断言 / 非空标记 / 类型声明块），保留运行时代码。 */
export function stripTypes(text) {
    return String(text)
        .replace(IFACE_BLOCK, '')
        .replace(TYPE_ALIAS, '')
        .replace(PAREN_CAST, '$1')
        .replace(AS_OBJECT_CAST, '')
        .replace(AS_STMT_CAST, '')
        .replace(BARE_CAST, '')
        .replace(PARAM_TYPE, '$1')
        .replace(UNKNOWN_PARAM, '$1')
        .replace(PARAMS_OF, '')
        .replace(STMT_TYPE, '$1')
        .replace(VALUE_CAST, '')
        .replace(RET_TYPE, ')')
        .replace(OPTIONAL_PARAM, '$1')
        .replace(NON_NULL, ')')
        .replace(REDUNDANT_PAREN, '$1(');
}
