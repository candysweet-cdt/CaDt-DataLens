// test/_helpers/css.mjs：读取全局样式的合并文本。
//
// 背景（P）：`src/style.css`（16558 行）按原行序拆成了 `src/styles/*.css`
// 八个文件，由 main.js 依序 import。测试里对 CSS 的断言（选择器存在、属性取值、
// 主题覆盖顺序等）需要读"整个全局样式"，于是统一走这里。
//
// **顺序与环境一致**：这里的 ORDER 必须与 main.js 的 import 顺序相同——否则拼接出的
// 文本与浏览器看到的层叠顺序不符，断言"靠后的规则覆盖靠前的"这类场景会假绿。
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const STYLE_DIR = join(HERE, '..', '..', 'src', 'styles');

// 与 main.js 的 import 顺序一致（base 最先、tokens 紧随、theme-light 最后）。
const ORDER = [
    'base', 'tokens',
    // 公共组件基础样式（与 main.ts 的 import 顺序一致）
    'components/buttons', 'components/inputs', 'components/select',
    'components/dialogs', 'components/overlays', 'components/feedback',
    'app', 'ai', 'terminal', 'writing', 'windows/memo-view', 'settings', 'overlay', 'ai/summary', 'theme-light',
];

/** 合并后的全局样式文本（按原 style.css 的行序）。 */
export function readAllStyles() {
    return ORDER.map((name) => readFileSync(join(STYLE_DIR, name + '.css'), 'utf8')).join('\n');
}

/** 只读某一个样式文件（按名字，如 'ai'）。 */
export function readStyle(name) {
    if (!ORDER.includes(name)) throw new Error('未知样式文件：' + name + '（可选：' + ORDER.join('/') + '）');
    return readFileSync(join(STYLE_DIR, name + '.css'), 'utf8');
}
