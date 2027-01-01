# 图标规范（Icon Guidelines）

> 适用范围：`frontend/` 下所有界面代码（HTML / TS / CSS），含菜单、工具栏、状态栏、
> 标签页、面板、对话框、弹出层等一切 UI。插件如需展示图标也应遵循本规范。

## 核心规则

1. **UI 图标一律使用内联 SVG，禁止用文字字符充当图标。**
   历史教训：终端面板曾用全角 `＋`、`▾`、`✕` 当按钮图标——它们来自 UI 正文字体，
   字号、基线、粗细互不一致，跨主题/跨字体时还会变形。
2. 同样禁止的还有：emoji（⭐ ❌ 🔔 等）与图标字体（Segoe MDL2 Assets 等）。
   图标字体本质仍是字符码位，且 Segoe MDL2 已被微软弃用，可用性无保障。
3. 图标统一取自 `frontend/src/core/icons.ts`。运行时调用 `iconSvg()`，静态窗口模板写
   `<cadt-icon>`，由 Vite 调用同一函数生成内联 SVG。两处都不要手写图形路径。
4. **禁止影子注册表 / 局部图标表**（2026-11-22 图标收编后定）：业务模块不得自建
   `icons` 对象、`icon()` 工厂或成组内联 `<svg>` 字面量——同语义复用同一份 SVG 是默认路径。
   文件类型 `core/fileicons*.ts`、品牌 `ai/core/ai-provider-icons.ts` 和
   AI 可视化引擎 `core/render/` 各自管理自己的图形。
5. **`iconHtml` 只允许 `iconSvg()` 来源**；其他来源必须带 `// iconHtml-exception:` 原因注释
   （现有永久例外：`shell/app-actions.js`、`explorer/new-file-menu.js` 走 fileIconSpec
   文件类型域）。

## 统一视觉参数

| 参数 | 值 |
|---|---|
| viewBox | `0 0 16 16`（路径一律按 16 网格绘制，留 2px 边距） |
| 描边 | `fill="none" stroke="currentColor" stroke-width="1.4"` |
| 端点/拐角 | `stroke-linecap="round" stroke-linejoin="round"` |
| 颜色 | 跟随文字 `currentColor`，hover 变化由外层类控制 |
| 尺寸 | 默认 14px，可传 12 / 14 / 16 / 20 / 32。静态模板还保留 10px 紧凑尺寸。CSS 可以覆盖宽高 |
| 实心例外 | 语义需要实心的（如 star），在注册表内单独覆盖 `fill="currentColor" stroke="none"` |

## 取用方式

```ts
import {iconSvg, renderMenuIcon} from '../core/icons.ts';

// 1) JS 动态创建的图标：拿 <svg> 字符串塞进 innerHTML
el.innerHTML = iconSvg('close', 12);

// 2) 菜单项图标（勾选 ✓ > 主题色板 swatch > iconHtml > 命名图标 的优先级）
//    contextmenu.js 与主菜单 renderDropdown 都经由它渲染
renderMenuIcon(iconSpan, item);          // item.icon 传命名图标，如 'eraser'
```

静态模板按 `name`、`size`、`class` 的顺序写属性，后两项可以省略。使用双引号和完整闭合标签。

```html
<button class="dialog-close" aria-label="关闭"><cadt-icon name="close" size="10"></cadt-icon></button>
<cadt-icon name="chevron-down" size="10" class="ws-chev"></cadt-icon>
```

Vite 在设置窗口提取共享片段后，调用 `frontend/scripts/static-icons.ts` 的 `expandStaticIcons()`。
开发和生产页面直接得到 `<svg aria-hidden="true">`，`class` 会移到 SVG 根元素。按钮自身提供可访问名称。
键名未注册或格式不符时转换报错。读取模板验证最终 DOM 的测试也要先调用该函数。

## 新增图标流程

1. 先查 `core/icons.ts` 的 `ICONS` 注册表，避免重复；
2. 没有就登记一个语义化 kebab-case 键名（如 `diff`、`open-folder`）并按上表参数画路径；
3. 业务代码一律用命名图标。`LEGACY_ICONS`（旧 Segoe MDL2 码位 → 命名图标的映射）
   仅为外部插件菜单数据的兼容保留（本仓 src 已零码位），**新代码禁止使用码位**；
4. 同一个键在不同语境下如果需要两种造型（如 删除=垃圾桶 / 清屏=橡皮），
   登记两个键，不要复用一个码位。

## 护栏（规范靠机制不靠自觉）

`frontend/test/core/icon-guard.test.ts`（已登记 `npm test`）覆盖业务源码、注册表和主窗口模板。

1. 业务代码禁止内联 `<svg>` 字面量——例外域直接豁免，其余存量进按文件计数基线，
   **只减不增**（仿 `form-controls-factory` 基线；`PRINT_ICON_BASELINE=1` 可重印快照）；
2. 菜单数据禁止遗留 MDL2 码位（`icon: 'E8C8'` 一类），基线已清零；
3. `iconHtml` 只允许 `iconSvg()` 来源，其他来源须带 `// iconHtml-exception:` 注释；
4. 注册表自身：图形不得含硬编码颜色（一律 `currentColor`）、不得嵌套 `<svg>`。
5. 字面量图标键必须已注册，调用尺寸须符合上表。
6. `index.html` 禁止手写 SVG，模板转换后检查首帧图标、类名和装饰性标记。

新增图标想让护栏保持绿：**先登记注册表、再用 `iconSvg()`**，不是加基线豁免。

## 例外（不算图标，允许保留）

- **文案中的省略号 `…`**：表示点击后弹对话框的菜单/按钮文案惯例（如"导出…"）；
- **分隔符与占位符**：`·`（关于页分隔）、`—`（空值占位）、`，`（中文文本）；
- **提示/标题里的符号说明**：如 tooltip 里描述快捷键的 `↑ / ↓`、图片尺寸的 `1920 × 1080`；
- **文件树的"文字缩写"图标主题（mono）**：属于文件内容标识而非 UI 图标，由
  `fileicons.js` 主题体系管理；
- **状态圆点**（未保存标记）：用纯 CSS `border-radius: 50%` 实现，不引字符。

## 检查清单（提交前自检）

- [ ] `npm test` 中的 `icon-guard` 测试全部通过；
- [ ] 全局搜索 `Segoe MDL2`、`&#xE`、`String.fromCharCode(0xE` 应无结果；
- [ ] 全局搜索 `＋ ▾ ▸ ✕ ★ ✓ ○ ● ▶ ◀` 等字符只应出现在注释/文案/本规范里；
- [ ] 新图标已在 `core/icons.ts` 登记，且遵循统一视觉参数；
- [ ] 图标在暗色/亮色主题下均通过 `currentColor` 着色，无硬编码颜色
      （`market-stars` 的金星等品牌色除外）。
