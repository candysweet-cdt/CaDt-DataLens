// 把内置模型配置表导出成远端单文件仓库（cadt-datalens-data/model-catalog）用的目录文件。
// 用法：
//   node scripts/export-model-catalog.mjs > catalog.json        # 默认：v1 旧格式（catalog.json）
//   node scripts/export-model-catalog.mjs --v2 > catalog.v2.json # 显式 v2：正式真源 model-catalog.v2.json
//   node scripts/export-model-catalog.mjs --format v2          # 同上
// 内置表（frontend/src/ai/core/model-catalog-v1.ts）是随版本发布的快照，仓库里那份是
// 不发版也能更新的远端表；两者格式完全一致，字段归一与合并规则都在同一个模块里。
// v2 导出会先跑全量校验（含原文重复键），发布形态去掉本地 `$schema` 引用。
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {BUILTIN_CATALOG} from '../frontend/src/ai/core/model-catalog-v1.ts';
import {parseModelCatalogV2Text} from '../frontend/src/core/ai-settings/model-catalog-validator.ts';

const args = process.argv.slice(2);
const v2 = args.includes('--v2') || args.includes('--format=2')
    || args.some((arg, index) => arg === '--format' && args[index + 1] === '2')
    || args.some((arg, index) => arg === '--format' && args[index + 1] === 'v2');

if (v2) {
    const sourcePath = fileURLToPath(new URL('../frontend/src/ai/core/model-catalog.v2.json', import.meta.url));
    const text = readFileSync(sourcePath, 'utf8');
    const result = parseModelCatalogV2Text(text);
    if (!result.ok) {
        const detail = result.errors.slice(0, 5)
            .map((e) => (e.id ? e.id + ' ' : '') + (e.path || '$') + '：' + e.reason)
            .join('；');
        process.stderr.write('[export-model-catalog] v2 校验失败（' + result.errors.length + ' 项）：' + detail + '\n');
        process.exit(1);
    }
    const {catalog} = result;
    const output = {
        schemaVersion: catalog.schemaVersion,
        revision: catalog.revision,
        source: catalog.source,
        profiles: catalog.profiles,
        models: catalog.models,
    };
    process.stdout.write(JSON.stringify(output, null, 2) + '\n');
} else {
    const output = {
        version: BUILTIN_CATALOG.version,
        source: 'cadt-datalens-data/model-catalog',
        models: BUILTIN_CATALOG.models,
    };
    process.stdout.write(JSON.stringify(output, null, 2) + '\n');
}
