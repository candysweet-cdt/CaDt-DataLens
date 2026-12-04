// panel-source.mjs：把「ai-panel.ts 闭包 + 已迁出的 pure-* / 面板域模块」拼成一份可用于源码断言的文本。
//
// 为什么需要：2026-12 的 ai-panel 瘦身把纯函数搬进 src/ai/panel/pure-*.ts，把面板菜单与浮层
// 构造器搬进 src/ai/settings/ai-settings-menus.ts，而一批「源码接线守卫」测试仍按
// `function xxx(` 在 ai-panel.ts 里切片——搬走的函数就此从断言里消失，测试红得莫名其妙
// （不是行为坏了，是切片锚点不在了）。
//
// 用法：
//   import {panelSource} from './_helpers/panel-source.mjs';
//   const panel = panelSource();          // 默认含 ai-panel.ts + 全部 pure-*（已剥 export）
//
// 说明：剥掉行首 `export ` 是为了让 `function xxx(` 这种锚点同时命中 `export function xxx(`。
// 只影响文本断言的匹配，不改任何真实代码。
import {readFileSync, readdirSync} from 'node:fs';
import {stripTypes} from '../../_helpers/source-normalize.mjs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const AI_DIR = fileURLToPath(new URL('../../../src/ai/', import.meta.url));

/** ai-panel.ts 本体（默认保留 exports 原样）。 */
export function panelFile() {
    // 迁移 .ts 后参数带类型标注（`: any` / `as any` / `!`），源码断言的锚点是「代码形状」，
    // 统一过一道类型擦除，正则不必逐条容忍类型语法（见 test/_helpers/source-normalize.mjs）。
    return stripTypes(readFileSync(join(AI_DIR, 'ai-panel.ts'), 'utf8'));
}

/** src/ai/panel/ 下所有 pure-* 模块的源码，行首 export 已剥。 */
export function pureSources() {
    const dir = join(AI_DIR, 'panel');
    return readdirSync(dir)
        .filter((name) => /^pure-.*\.ts$/.test(name))
        .sort()
        .map((name) => stripTypes(readFileSync(join(dir, name), 'utf8')).replace(/^export /gm, ''))
        .join('\n');
}

/**
 * 从面板闭包搬进域模块、但**行为仍是面板的**源码（行首 export 已剥）。
 *
 * 2026-12-03 B10：权限菜单 / 更多菜单 / 用量明细 / 模型列表多选整块搬进
 * settings/ai-settings-menus.ts。源码断言若只读 ai-panel.ts，这四个构造器会从断言里
 * 消失——红得不是行为坏了，而是切片锚点搬了家（与 pure-* 那次同因）。
 */
const MOVED_DOMAIN_MODULES = [
    'settings/ai-settings-menus.ts',
    // B38：权限胶囊 / 计划开关 / 桌面提示的渲染整块搬进 session/，源码断言随锚点走。
    'session/ai-session-permission-view.ts',
];

export function movedDomainSources() {
    return MOVED_DOMAIN_MODULES
        .map((rel) => stripTypes(readFileSync(join(AI_DIR, rel), 'utf8')).replace(/^export /gm, ''))
        .join('\n');
}

/** ai-panel.ts + 全部 pure-* + 已搬出的面板域模块，拼成一份（推荐）。 */
export function panelSource() {
    return panelFile() + '\n' + pureSources() + '\n' + movedDomainSources();
}
