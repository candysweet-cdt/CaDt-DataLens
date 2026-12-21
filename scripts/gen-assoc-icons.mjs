// gen-assoc-icons.mjs：生成 Windows 文件关联图标（.ico，多尺寸，右下角甜澄角标）。
//
// 图标源与应用内文件图标主题完全同源：直接 import frontend/src/core/fileicons.ts
// 的主题解析链（开源图标集 vscode-icons + OS_EXTRA_ICONS 补充图标 + mono 兜底），
// 保证资源管理器里看到的图标和应用内文件树一致。
//
// 流程：SVG → 本机 Chrome 无头渲染 256px PNG → Pillow 合成角标并打包 ICO。
// 产物写 internal/integration/icons/<图标组>.ico，由 integration 包 go:embed。
//
// 用法：node scripts/gen-assoc-icons.mjs [--check]
//   --check 只校验产物存在且非空（供门禁/CI 快速检查，不重渲染）。
//
// 依赖：Node ≥22（原生跑 .ts）、本机 Chrome、Python + Pillow（仅生成时需要，
// 产物 .ico 入库后运行时零依赖）。

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'internal', 'integration', 'icons');
const mascotPath = join(root, 'frontend', 'public', 'brand', 'mascot.png');
const SIZES = [256, 128, 48, 32, 16];

// 图标组 → 覆盖后缀。分组与 frontend/src/core/fileicons.ts 的 EXTENSIONS 对齐：
// 只收「CaDt-DataLens 能打开查看/编辑」的类型；媒体/图片类只读打开也收（双击进预览）。
// 组名即 .ico 文件名（小写），组内任一后缀的代表文件名传给 fileIconSpec 取 SVG。
const GROUPS = {
    json: ['json', 'jsonc', 'json5'],
    jsonl: ['jsonl', 'ndjson'],
    yaml: ['yaml', 'yml'],
    xml: ['xml', 'svg', 'xsd', 'xsl', 'xslt'],
    csv: ['csv', 'tsv'],
    toml: ['toml'],
    ini: ['ini', 'cfg', 'conf', 'properties'],
    md: ['md', 'markdown', 'mdx'],
    text: ['txt', 'text'],
    log: ['log'],
    patch: ['patch', 'diff'],
    image: ['png', 'jpg', 'jpeg', 'jfif', 'gif', 'bmp', 'webp', 'ico', 'tif', 'tiff', 'avif', 'heic', 'heif', 'psd', 'raw', 'cr2', 'nef', 'arw', 'dng'],
    video: ['mp4', 'm4v', 'webm', 'mov', 'mkv', 'avi', 'flv', 'wmv', 'mpg', 'mpeg', 'm2ts', '3gp', 'ogv'],
    audio: ['wav', 'mp3', 'ogg', 'oga', 'opus', 'flac', 'm4a', 'aac', 'weba', 'wma'],
    binary: ['bin', 'dat', 'exe', 'dll', 'zip', 'gz'],
    js: ['js', 'mjs', 'cjs', 'jsx'],
    ts: ['ts', 'tsx'],
    html: ['html', 'htm'],
    css: ['css', 'scss', 'less'],
    py: ['py', 'pyw'],
    sh: ['sh', 'bash', 'zsh'],
    ps: ['ps1', 'psm1'],
    bat: ['bat', 'cmd'],
    sql: ['sql'],
    go: ['go'],
    cadt: ['cdt'],
    java: ['java'],
    kotlin: ['kt', 'kts'],
    lua: ['lua'],
    vue: ['vue'],
    php: ['php', 'php3', 'php4', 'php5', 'phtml'],
    rust: ['rs'],
    cpp: ['cpp', 'cc', 'cxx', 'c++', 'hpp', 'hh', 'hxx', 'h++', 'h', 'c'],
    csharp: ['cs', 'csx'],
    docker: ['dockerfile'],
    make: ['mk'],
    cmake: ['cmake'],
};

// 代表文件名 → 期望命中的图标 id（fileIconSpec 的解析结果）。用于校验分组没有漂移：
// 若上游 fileicons 改了 EXTENSIONS 映射，这里会显式失败而不是悄悄生成错图标。
const EXPECTED_ID = {
    json: 'json', jsonl: 'jsonl', yaml: 'yaml', xml: 'xml', csv: 'csv', toml: 'toml',
    ini: 'ini', md: 'md', text: 'text', log: 'log', patch: 'patch', image: 'image',
    video: 'video', audio: 'audio', binary: 'binary', js: 'js', ts: 'ts', html: 'html',
    css: 'css', py: 'py', sh: 'sh', ps: 'ps', bat: 'bat', sql: 'sql', go: 'go', cadt: 'cadt',
    java: 'java', kotlin: 'kotlin', lua: 'lua', vue: 'vue', php: 'php', rust: 'rust',
    cpp: 'cpp', csharp: 'csharp', docker: 'docker', make: 'make', cmake: 'cmake',
};

function findChrome() {
    const candidates = [
        process.env.CHROME_PATH,
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ].filter(Boolean);
    for (const c of candidates) {
        if (existsSync(c)) return c;
    }
    return null;
}

function renderPng(chrome, svg, outPng) {
    // Chrome 无头截图：把 SVG 包进 256x256 画布居中渲染。SVG 自带 viewBox，
    // width/height 强制 256 后由浏览器按 viewBox 等比缩放（preserveAspectRatio 默认居中）。
    const html = '<!doctype html><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:transparent}svg{display:block}</style>' +
        svg.replace(/<svg([^>]*)>/, (m, attrs) => {
            const cleaned = attrs.replace(/\saria-hidden="[^"]*"/g, '').replace(/\swidth="[^"]*"/g, '').replace(/\sheight="[^"]*"/g, '');
            return '<svg' + cleaned + ' width="256" height="256">';
        });
    const tmpHtml = outPng + '.html';
    writeFileSync(tmpHtml, html, 'utf8');
    const r = spawnSync(chrome, [
        '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
        '--default-background-color=00000000', '--force-device-scale-factor=1',
        '--window-size=256,256', '--screenshot=' + outPng, 'file:///' + tmpHtml.replace(/\\/g, '/'),
    ], { encoding: 'utf8', timeout: 60000 });
    rmSync(tmpHtml, { force: true });
    if (r.status !== 0 || !existsSync(outPng)) {
        throw new Error('Chrome 渲染失败: ' + (r.stderr || '').slice(0, 500));
    }
}

function composeAndPack(pngByGroup) {
    // Pillow 合成：每个组一张 256 底图 + 右下角甜澄角标（圆形白边底盘），
    // 再逐尺寸缩放打包成 .ico。16px 时角标占比过大且五官糊，自动隐藏角标。
    const py = `
import json, sys
from PIL import Image

mascot_path = sys.argv[1]
out_dir = sys.argv[2]
groups = json.loads(sys.argv[3])
sizes = [int(x) for x in sys.argv[4].split(',')]

mascot = Image.open(mascot_path).convert('RGBA')

def badge(size):
    # 角标无底盘直贴（作者拍板）：甜澄本体占图标宽约 38%，直接叠右下角。
    d = max(8, round(size * 0.38))
    return mascot.resize((d, d), Image.LANCZOS)

for name, png_path in groups.items():
    base = Image.open(png_path).convert('RGBA')
    frames = []
    for s in sizes:
        frame = base.resize((s, s), Image.LANCZOS) if s != 256 else base.copy()
        if s >= 32:
            b = badge(s)
            frame.alpha_composite(b, (s - b.width - max(2, s // 32), s - b.height - max(2, s // 32)))
        frames.append(frame)
    frames[0].save(out_dir + '/' + name + '.ico', format='ICO', sizes=[(s, s) for s in sizes], append_images=frames[1:])
print('packed', len(groups))
`;
    const scriptPath = join(outDir, '..', '.gen-assoc-icons.py');
    writeFileSync(scriptPath, py, 'utf8');
    try {
        const r = spawnSync('python', [scriptPath, mascotPath, outDir, JSON.stringify(pngByGroup), SIZES.join(',')], { encoding: 'utf8', timeout: 300000 });
        if (r.status !== 0) throw new Error('Pillow 合成失败: ' + (r.stderr || r.stdout || '').slice(0, 800));
        process.stdout.write(r.stdout);
    } finally {
        rmSync(scriptPath, { force: true });
    }
}

async function main() {
    const checkOnly = process.argv.includes('--check');
    mkdirSync(outDir, { recursive: true });

    if (checkOnly) {
        const missing = Object.keys(GROUPS).filter((g) => {
            const p = join(outDir, g + '.ico');
            return !existsSync(p) || readFileSync(p).length === 0;
        });
        if (missing.length) {
            console.error('缺少图标产物: ' + missing.join(', ') + '（先跑 node scripts/gen-assoc-icons.mjs 生成）');
            process.exit(1);
        }
        console.log('关联图标产物齐全: ' + Object.keys(GROUPS).length + ' 组');
        return;
    }

    const chrome = findChrome();
    if (!chrome) throw new Error('找不到 Chrome/Edge（可用 CHROME_PATH 指定）');
    if (!existsSync(mascotPath)) throw new Error('找不到看板娘图: ' + mascotPath);

    const { fileIconSpec } = await import('../frontend/src/core/fileicons.ts');

    const tmpDir = join(outDir, '..', '.gen-assoc-icons-tmp');
    mkdirSync(tmpDir, { recursive: true });
    try {
        const pngByGroup = {};
        for (const [group, exts] of Object.entries(GROUPS)) {
            const spec = fileIconSpec('probe.' + exts[0]);
            const expect = EXPECTED_ID[group];
            if (spec.id !== expect) {
                throw new Error('图标组 ' + group + ' 代表后缀 .' + exts[0] + ' 命中 id=' + spec.id + '，期望 ' + expect + '（fileicons 映射漂移，需同步更新本脚本分组）');
            }
            const svg = spec.svg;
            if (!svg || svg.includes('viewBox="0 0 16 16"')) {
                // mono 兜底（16x16 currentColor 徽章）在资源管理器里是单色线条，
                // 且 currentColor 无上下文会渲染成黑/白不可控——这类组必须在上游补彩色图标，
                // 这里显式失败，避免生成一份难看的产物悄悄入库。
                throw new Error('图标组 ' + group + ' 只命中 mono 兜底（' + svg.slice(0, 60) + '…），请先在 fileicons.ts 给该类型补彩色图标');
            }
            const png = join(tmpDir, group + '.png');
            renderPng(chrome, svg, png);
            pngByGroup[group] = png;
            console.log('rendered', group, '(' + exts.length + ' 后缀)');
        }
        composeAndPack(pngByGroup);
    } finally {
        rmSync(tmpDir, { recursive: true, force: true });
    }

    // 清理已不在分组内的旧产物（改名/删组时防止残留 .ico 被 embed 进 exe）。
    const keep = new Set(Object.keys(GROUPS).map((g) => g + '.ico'));
    for (const f of readdirSync(outDir)) {
        if (f.endsWith('.ico') && !keep.has(f)) {
            rmSync(join(outDir, f), { force: true });
            console.log('removed stale', f);
        }
    }
    console.log('done ->', outDir);
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
