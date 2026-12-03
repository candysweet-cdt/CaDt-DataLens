// test/_helpers/src-read.mjs：源码守卫的统一读取入口。
//
// 背景（2026-12）：main.ts 瘦身期间，一批守卫因为硬编码 `read('main.ts')` 集体误报——
// 代码搬走以后，它们的正则扫不到实现，而失败信息看起来像「功能没了」。这一轮改了
// 十几个测试文件，每次搬迁都要重复一次。
//
// 用法：守卫按**逻辑单元**读，不写文件路径。
//     readImpls(['main', 'global-keydown'])                     // 组合根 + 已迁出的实现
//     readImpls(['main', 'settings-normalize']) + readSrc('core/format-settings.ts')
//
// 新增实现模块时只在 LOCATIONS 里加一行；守卫不必知道文件在哪。
// 未登记的名字会直接抛错——静默回落到「读不到」会让守卫变成空转，比报错更糟。
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..', '..', 'src');

/**
 * 逻辑单元 → 实现文件（相对 src）。
 * 只登记「从组合根迁出、且被源码守卫盯过」的模块；稳定的 core 模块不必进表，
 * 守卫用 readSrc() 直接读。
 */
export const LOCATIONS = {
    main: 'main.ts',
    'settings-fonts': 'settings/controls/settings-fonts.ts',
    'settings-normalize': 'settings/runtime/settings-normalize.ts',
    'settings-bindings': 'settings/runtime/settings-bindings.ts',
    'global-keydown': 'shell/global-keydown.ts',
    'terminal-events': 'shell/terminal-events.ts',
    'browser-events': 'shell/browser-events.ts',
    'ai-panel-deps': 'shell/ai-panel-deps.ts',
    'ai-panel-events': 'shell/ai-panel-events.ts',
    'ai-group-wiring': 'ai/group/ai-group-wiring.ts',
};

/** 已登记的全部逻辑单元名。 */
export const IMPL_UNITS = Object.keys(LOCATIONS);

/** 读任意 src 下的文件（相对 src，如 'core/format-settings.ts'）。 */
export function readSrc(rel) {
    return readFileSync(join(SRC, rel), 'utf8');
}

/** 读一个逻辑单元。未登记的名字直接抛错，不做路径回落。 */
export function readImpl(unit) {
    const rel = LOCATIONS[unit];
    if (!rel) throw new Error('未登记的逻辑单元：' + unit + '（在 test/_helpers/src-read.mjs 的 LOCATIONS 里加一行）');
    return readFileSync(join(SRC, rel), 'utf8');
}

/**
 * 按顺序拼接若干逻辑单元。顺序有意义（守卫常断言「A 出现在 B 之前」），
 * 调用方显式列出，不提供「一次读全部」的捷径——那会让断言误匹配到无关模块。
 */
export function readImpls(units) {
    const list = Array.isArray(units) ? units : [units];
    return list.map((unit) => readImpl(unit)).join('\n');
}
