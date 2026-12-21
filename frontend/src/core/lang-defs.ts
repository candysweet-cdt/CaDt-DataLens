// core/lang-defs.ts：语言环境 / 格式选项的共享常量（P5 设置独立候选从 writing-ui 下沉）。
// 只放纯数据：语言×工具×包范围的定义表与编码/缩进/换行选项表。
// 消费方：editor/writing/writing-ui.ts（设置窗旧装配）与独立设置候选（settings-standalone）——
// 两侧必须读同一份，不允许再复制第二份表。
export type LangToolDef = {id: string; name: string; optional?: boolean};
export type LangDef = {id: string; name: string; tools: LangToolDef[]; pkgs?: Array<{id: string; label: string}>};

export const LANG_DEFS: LangDef[] = [
    {id: 'python', name: 'Python', tools: [{id: 'python', name: '解释器'}, {id: 'pip', name: 'pip', optional: true}], pkgs: [{id: 'env', label: '当前环境'}]},
    {id: 'node', name: 'Node.js', tools: [{id: 'node', name: 'Node'}, {id: 'npm', name: 'npm'}, {id: 'pnpm', name: 'pnpm', optional: true}, {id: 'yarn', name: 'yarn', optional: true}], pkgs: [{id: 'global', label: '全局（npm -g）'}, {id: 'project', label: '项目（node_modules）'}]},
    {id: 'go', name: 'Go', tools: [{id: 'go', name: 'Go 工具链'}], pkgs: [{id: 'project', label: '项目依赖（go.mod）'}]},
    {id: 'cadt', name: 'CaDt', tools: [{id: 'cadt', name: '编译器（cadt）'}]},
    {id: 'java', name: 'Java', tools: [{id: 'java', name: 'JDK'}, {id: 'maven', name: 'Maven', optional: true}, {id: 'gradle', name: 'Gradle', optional: true}]},
    {id: 'c', name: 'C', tools: [{id: 'c', name: '编译器（gcc / clang）'}, {id: 'cmake', name: 'CMake', optional: true}]},
    {id: 'cpp', name: 'C++', tools: [{id: 'cpp', name: '编译器（g++）'}, {id: 'cmake', name: 'CMake', optional: true}]},
    {id: 'rust', name: 'Rust', tools: [{id: 'rust', name: 'rustc'}, {id: 'cargo', name: 'cargo'}]},
    {id: 'php', name: 'PHP', tools: [{id: 'php', name: 'PHP'}, {id: 'composer', name: 'Composer', optional: true}]},
    {id: 'ruby', name: 'Ruby', tools: [{id: 'ruby', name: 'Ruby'}, {id: 'gem', name: 'gem'}]},
    {id: 'lua', name: 'Lua', tools: [{id: 'lua', name: 'Lua'}]},
];

export type OptionPair = [string, string];

export const ENCODINGS: OptionPair[] = [['auto', '自动'], ['utf-8', 'UTF-8'], ['gbk', 'GBK'], ['gb18030', 'GB18030'], ['iso-8859-1', 'ISO-8859-1'], ['us-ascii', 'US-ASCII']];
export const CONVERT_ENCODINGS: OptionPair[] = [['utf-8', 'UTF-8'], ['gbk', 'GBK'], ['gb18030', 'GB18030'], ['iso-8859-1', 'ISO-8859-1'], ['us-ascii', 'US-ASCII']];
export const INDENTS: OptionPair[] = [['2', '2 空格'], ['4', '4 空格'], ['tab', 'Tab']];
export const EOLS: OptionPair[] = [['follow', '跟随原文件'], ['lf', 'LF'], ['crlf', 'CRLF']];
