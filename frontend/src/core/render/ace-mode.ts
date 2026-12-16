// @ts-check
// 文件名映射单独成叶子；轻量窗不应加载 XML/YAML/TOML 解析器。
const extensionAceModes = {
    json: 'json', jsonc: 'json5', json5: 'json5', jsonl: 'json', ndjson: 'json',
    yaml: 'yaml', yml: 'yaml', xml: 'xml', svg: 'xml', xsd: 'xml', xsl: 'xml', xslt: 'xml', plist: 'xml',
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
    ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
    py: 'python', pyw: 'python', pyi: 'python',
    md: 'markdown', markdown: 'markdown', mdx: 'markdown',
    html: 'html', htm: 'html', xhtml: 'html', css: 'css', scss: 'scss', less: 'less',
    sh: 'sh', bash: 'sh', zsh: 'sh', ksh: 'sh', bat: 'batchfile', cmd: 'batchfile',
    ps1: 'powershell', psm1: 'powershell', psd1: 'powershell',
    go: 'golang', mod: 'gomod', work: 'gomod', sum: 'gosum',
    java: 'java', kt: 'kotlin', kts: 'kotlin', lua: 'lua', sql: 'sql',
    toml: 'toml', ini: 'ini', properties: 'properties', conf: 'ini', cfg: 'ini',
    c: 'c_cpp', h: 'c_cpp', cpp: 'c_cpp', cc: 'c_cpp', cxx: 'c_cpp', 'c++': 'c_cpp',
    hpp: 'c_cpp', hh: 'c_cpp', hxx: 'c_cpp', ino: 'c_cpp',
    cs: 'csharp', rs: 'rust', rb: 'ruby', php: 'php', phtml: 'php', swift: 'swift',
    m: 'objectivec', mm: 'objectivec', pl: 'perl', pm: 'perl', t: 'perl', r: 'r',
    dart: 'dart', scala: 'scala', sc: 'scala', groovy: 'groovy', gradle: 'groovy', nf: 'groovy',
    mak: 'makefile', mk: 'makefile', cmake: 'cmake', dockerfile: 'dockerfile',
    diff: 'diff', patch: 'diff',
    vue: 'vue', proto: 'protobuf', graphql: 'graphqlschema', gql: 'graphqlschema',
};

// 无扩展名或约定文件名按整体名匹配（base 一律小写后比较）
export const fileNameAceModes = {
    dockerfile: 'dockerfile',
    makefile: 'makefile', gnumakefile: 'makefile',
    'cmakelists.txt': 'cmake',
    jenkinsfile: 'groovy',
    gemfile: 'ruby', rakefile: 'ruby',
    '.gitignore': 'gitignore', '.gitattributes': 'gitignore', '.gitmodules': 'gitignore', '.dockerignore': 'gitignore',
    '.editorconfig': 'ini', '.env': 'ini',
    '.npmrc': 'ini', '.gitconfig': 'ini', '.npmignore': 'gitignore',
    '.babelrc': 'json', '.prettierrc': 'json', '.eslintrc': 'json',
};

/**
 * 解析文件名对应的 Ace 语法高亮模式。
 * 优先级：整体文件名（Makefile / .gitignore 这类）→ 扩展名 → 格式驱动的 aceMode → 纯文本。
 * @param {string} fileName 文件名（可含路径）
 * @param {object|null} driver detectFormat 返回的格式驱动，可含 aceMode 字段
 * @returns {string} 完整 Ace 模式串，如 'ace/mode/json'
 */
export function aceModeFor(fileName: string, driver?: {aceMode?: string} | null): string {
    const base = (String(fileName || '').split(/[\\/]/).pop() || '').toLowerCase();
    const nameMode = (fileNameAceModes as Record<string, string>)[base] || (fileNameAceModes as Record<string, string>)[base.replace(/\.[^.]*$/, '')];
    const dot = base.lastIndexOf('.');
    const ext = dot < 0 ? '' : base.slice(dot + 1);
    return 'ace/mode/' + (nameMode || (extensionAceModes as Record<string, string>)[ext] || driver?.aceMode || 'text');
}

