// 把内置预设目录导出成远端单文件仓库（cadt-datalens-data/preset-catalog）用的 catalog.json。
// 用法：node scripts/export-preset-catalog.mjs > catalog.json
//
// 内置目录（internal/mcpbridge/presets/catalog.json）随版本发布；远端那份不发版也能更新。
// 两者格式完全一致：Go 侧 mcpbridge.ParseCatalog / MergeCatalogs 是唯一解析与合并真源，
// 这个脚本只做「换 source 字段 + 去掉 hidden 条目 + 原样输出」，不做任何字段改写（改写会两边漂）。
//
// hidden 条目（自建 / 内网网关）**不进公开目录**：它们的 baseUrl 只在本机有意义，
// 公开出去既没用又泄漏内网地址；合并时内置的 hidden 条目也不会被远端取消隐藏。
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'internal', 'mcpbridge', 'presets', 'catalog.json');
const catalog = JSON.parse(readFileSync(source, 'utf8'));

const output = {
    version: catalog.version,
    source: 'cadt-datalens-data/preset-catalog',
    presets: (catalog.presets || []).filter((preset) => !preset.hidden),
};

process.stdout.write(JSON.stringify(output, null, 2) + '\n');
