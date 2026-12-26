# 前端表单控件规范（硬要求）

> 2026-11-15 定。适用 `frontend/index.html` 与 `frontend/src/` 的应用代码。
> 起因：项目长期混用自绘控件与浏览器原生控件，深色主题下「新增变量」等对话框冒出系统蓝勾选框、原生下拉；只改某一处样式会不断复发。

**新代码以 [公共 UI 入口与增量检查](frontend-ui-library.md) 为准。** 下表的静态 HTML 列用于识别已有结构，不是新代码的豁免；新增控件走公共工厂，静态页只留语义挂载点。

## 1. 硬规则

**禁止新增任何裸原生表单控件**：`<input>`（含 checkbox / radio）、`<select>`、`<textarea>`。四类控件一律走封装：

| 控件 | 动态创建（JS） | 静态 HTML |
| --- | --- | --- |
| 开关 | `createSwitch()` | `label.set-switch` 三段结构 |
| 紧凑行内复选框（文字在 label 内） | `createCheckbox()` | `label.set-check` 内含原生 checkbox + 文字 |
| 单选下拉 | `createSelect()`，返回完整触发器与选项浮层 | `<select data-app-select>`，应用启动时挂载 |
| 单行输入 | `createInput()` | `input.dlg-input` / `input.ai-settings-input` |
| 多行输入 | `createTextarea()` | `textarea.dlg-input` / `textarea.ai-settings-input.ai-settings-textarea` |
| 单选分段 | `createSegmentedControl()` | 容器空节点，挂载时由通用组件渲染 |

业务代码从 `frontend/src/core/ui/public.ts` 导入工厂，返回 `{element, control}`：`element` 是要 append 进 DOM 的节点，`control` 是值真源（读 `.value` / `.checked` 用它）。下拉的 `control` 保留原生值与事件，页面挂载 `element`。单选分段由 `core/ui/segmented-control.ts` 提供，返回 `{element, getValue, setValue, setItems, updateItem, destroy}`：组件只负责选项、滑块、选中态与无障碍，不定义业务。

动态原生下拉节点由 `core/ui/form-controls.ts` 内部构造。

## 2. 标准写法

### 动态创建

```js
import {createSwitch, createCheckbox, createSelect, createInput, createTextarea} from '../core/ui/public.ts';

const enabled = createSwitch({id: 'foo-enabled', checked: true, onChange: save});
row.appendChild(enabled.element);          // 读值：enabled.control.checked

const compact = createCheckbox({id: 'foo-fuzzy', label: '模糊', checked: false, onChange: save});
row.appendChild(compact.element);          // 读值：compact.control.checked

const scope = createSelect({
    id: 'foo-scope',
    options: [{value: 'a', label: 'A'}, {value: 'b', label: 'B', selected: true}],
    onChange: save,
});
row.appendChild(scope.element);
scope.setValue('a'); // 同步标签，程序回填保持静默
scope.setOptions([{value: 'c', label: 'C'}], 'c');

const name = createInput({id: 'foo-name', placeholder: 'MY_API_KEY', spellcheck: false, autocomplete: 'off'});
const prompt = createTextarea({id: 'foo-prompt', rows: 5, spellcheck: false});
```

`placeholder` 只是输入提示，`Tab` 只做焦点切换——任何输入框都不得把 `placeholder` 文本填进 `value`（历史上的「空值 Tab 填 placeholder」已移除）。

输入法组字态约定：文本输入框、搜索框、弹窗的 `keydown` 处理（Enter 提交、Esc 关闭、↑↓ 移动高亮）开头必须先判 `isComposingKey(e)`（`core/keymap.ts`，覆盖 `isComposing` 与 `keyCode === 229`）并放行——组字期间这些键属于输入法选词，不能触发提交、关窗或列表跳转。

### 静态 HTML

```html
<!-- 开关：三段结构固定；标签文字放行内的 .set-title，不要塞进 label（会挤坏 track） -->
<label class="set-switch"><input type="checkbox" id="opt-foo"><span class="set-switch-track"></span><span class="set-switch-thumb"></span></label>

<select id="opt-bar" data-app-select class="opt-select"></select>
<input id="opt-baz" class="dlg-input" type="text" spellcheck="false" autocomplete="off">
<textarea id="opt-qux" class="dlg-input ai-settings-textarea" rows="5" spellcheck="false"></textarea>
```

## 3. 这些封装各自负责什么

- `.set-switch`：隐藏原生 checkbox，用 `.set-switch-track` / `.set-switch-thumb` 自绘（`style.css` 约 9643 行）。
- `.set-check`：紧凑行内复选框，label 内放原生 checkbox + 文字，外观沿用下方 `:where()` 全局兜底（不与 34×20 的开关混用）。
- 下拉由 `core/ui/controls/select-dropdown.ts` 提供触发器和全局选项浮层。选择会更新原生值源并派发 `input` / `change`，Esc 由弹层栈处理。动态下拉可传 `variant: 'compact'`，业务类追加到布局容器。
- **浮层宽度策略**：默认与触发器同宽，超长选项单行省略号 + 悬停补全（旧行为）。需要让浮层比触发器宽（触发器窄、选项是长句）时显式开启：动态 `createSelect({popWiden: true, popWidenMax: 1.5})`（`popWiden` 直接传数字即倍数），静态 `<select data-app-select data-pop-widen data-pop-widen-max="1.5" class="opt-select">`。开启后浮层按选项内容量宽，上限为触发器宽度 × 倍数（默认 1.5），超出部分改为**多行显示**而不是省略号截断；最终宽度仍受视口边界约束。
- `.dlg-input` / `.ai-settings-input`：统一边框、圆角、常态与聚焦背景、外发光。
- **描边只有一枚：`--ctl-line`**（定义在 `themes.json`，与 `--line-strong` 同层；曾写在 `tokens.css` 的 `:root`，跨层时别名会解析成空值、边框整条消失且不报错）。按钮 / 输入 / 多行输入 / 下拉触发器 / 数字步进 / 路径输入 / 浮层内搜索框与「清空·全选」全部吃它：**浅色 `var(--border)`（极浅，照 WorkBuddy 设置页参考图）、深色 `var(--line-strong)`**。**禁止**给单个控件另写描边色；`--border` 只用于分隔线与容器轮廓。
- **设置类页面统一口径 = 参考图口径**：`(.dialog-settings .settings-content, .apppage-root)` 下的输入 / 下拉 / 按钮 / 步进统一 `--ctl-h-lg`(32) 高、`--r-md`(8) 圆角；工具栏与表格内保持 28/6 紧凑档。只读字段走灰槽（`--surface-3`）无描边。
- **卡片边界 = 表面阶差 + 一枚极淡细边 `--card-edge`**：设置页 / 应用页面标签页的页面底走 `--apppage-bg`（浅色 `#f7f7f8`、深色 = 编辑器底），卡片靠阶差叠在上面；但浅色阶差只有 **1.07:1**（深色 1.28:1 够用），所以浅色额外给 `.set-card` 补 `inset 0 0 0 1px var(--card-edge)`（`#dcdfe4`，对白卡 1.34:1、对页面底 1.25:1），深色该令牌为 `transparent`（像素零变化）。细边刻意弱于控件描边（3.43:1），层级不打架。应用页面容器漏铺 `--apppage-bg` 时，浅色主题下白卡压白底，卡片和分组会整体消失（2026-12-11 外部工具页事故）。
- 设置页等固定宽度表单区的控件宽度走 `--ctl-w-*` 令牌（`tokens.css`：`--ctl-w-xs` 148 / `--ctl-w-md` 190 默认 / `--ctl-w-lg` 320 长地址）。单选下拉与多选触发器在 `.set-control` 下统一 `--ctl-w-md` 等宽对齐，不再按内容收缩或写裸 px；表格列、工具栏等自适应宽度不套令牌。
- `.ai-settings-textarea`：多行编辑器的字体、行高、最小高度；聚焦保持常态背景，不整块铺色。
- `--field-focus-bg` 统一取 `var(--hover)`（中性、随主题协调），11 个主题不许再各写硬编码色值。
- `style.css` 的「全局原生表单控件兜底」用 `:where()` 零特异性给遗留裸控件兜底。**它是兜底，不是许可**：不能因为兜底后好看了就继续写原生控件。

## 4. 存量与执行

- 遗留的输入框、复选框和文本域按文件登记在 `frontend/test/core/form-controls-factory.test.ts` 的 `BASELINE` 中，迁移时只减不增。
- 下拉门禁独立检查原生 DOM 创建与模板标签。静态 HTML 的下拉必须标记 `data-app-select`，仅写 `opt-select` 会失败。
- Git 图谱三个筛选器的分支回填、选中、Esc 与焦点恢复由 `npm run test:smoke` 在真实浏览器中验证。
- 新增 UI 与提交前都跑 `npm test`（见 `AGENTS.md`「验证与提交」）。
- 迁移存量优先从动态创建点下手：`ai/ai-panel.js`、`ai/ai-takeover.js`、`ai/ai-tool-cards.js`、`editor/patch-view.js`、`explorer/global-search.js`、`settings/settings-pane-envvars.js`、`settings/settings-pane-plugins.js`、`terminal/terminal-ui.js` 等；每迁一处把对应基线数字减一。
- **首轮已迁移（2026-11-15）**：`ai/ai-manage-dialogs.js`（1 个 select、1 个 textarea、3 个 input）与 `explorer/global-search.js`（1 个 select）改用工厂，基线相应从 6→1、3→2。迁移时给 `createInput` 传 `className` 覆盖默认 `.dlg-input`，保持各域原有外观零变化。
- **2026-11-22 改口径：不再只传域内类**。`className` 是整段覆盖（见第 5 节），只写 `ai-settings-input` 会丢掉 `.dlg-input` 的 7px 圆角 / 12.5px 字号 / hover 边框 / focus 外发光，看上去「像原生控件」（定时任务新建对话框的用户反馈）。现在统一写 `className: 'dlg-input ai-settings-input'`——`dlg-input` 给外观，域内类只给布局（flex / 宽度）；已改 `ai/ai-schedule.js`、`ai/ai-manage-dialogs.js`。
- **暂留一类**：带文字的紧凑行内复选框（技能列表、变量列表等）先按存量豁免。2026-11-17 工厂已补紧凑变体 `createCheckbox()`，`explorer/global-search.js` 的分类勾选已迁移（基线 2→0）；其余存量新写一律用 `createCheckbox`（或改用 `createSwitch` 的开关语义），不要新写裸 checkbox。

## 5. 易错点

- 对输入框等沿用 `applyCommon` 的工厂，`className` 会覆盖默认类。只传域内类（如 `ai-settings-input`）会丢掉 `.dlg-input` 的圆角 / 字号 / hover 边框 / focus 外发光，肉眼像「没用封装」（2026-11-22 定时任务对话框反馈）。要「封装外观 + 域内布局」就并列写 `'dlg-input ai-settings-input'`。
- 不要给 `.set-switch` 的 label 里塞文字，也不要只写 `<input type="checkbox">` 配 `accent-color`——那仍是原生组件。
- 不要在域模块里 `import main.js` 的绑定来造控件；`core/ui/form-controls.ts` 无 deps、不依赖声明顺序，可直接 import。
- 不要手写 `innerHTML` 拼表单控件再事后补 class：字符串里的标签同样会被静态扫描抓到。
- 下拉的 `className` 追加到容器。程序回填优先用 `setValue()` 或 `setOptions()`，用户选择通过 `change` 通知业务。
- **主副标题选项**：给 `<option>` 加 `data-subtitle`，`option.text` 写主标题（同时是触发器显示值），`settings-select.js` 会渲染成两行（`.ss-opt-rich` + `.ss-main` / `.ss-sub`）。没有该属性的选项保持单行，完全向后兼容；不要把「名字 · 描述」再拼进一个字符串里让它被截断。

## 6. fc- 组合控件（2026-11-28 起）

三个带结构与交互的控件同样走工厂（样式在 `style.css` 的「core/form-controls.js 的 fc- 工厂控件」段，测试在 `test/core/form-controls-factory.test.ts`）：

- `createNumber({value, min, max, step, unit, ...})`：`[- 输入 +]` 一体数字步进。按钮 / 键盘 ↑↓ / 手输三条路收敛到导出的纯函数 `stepNumber` / `normalizeNumberInput`（失焦钳制、非法回退上次有效值）；按钮长按连发（400ms 延迟后 110ms 一步）。返回 `{element, control, value}`：control 是中间的原生 input（字符串真源），`value` getter 返回数值。
- `createSlider({value, min, max, step, segments, format, ...})`：原生 `<input type=range>` + `.opt-range`（accent-color 跟主题，与设置页字号/温度滑杆同款），可选右侧等宽读数（`.fc-slider-value`，tabular-nums）。`segments: N` 把轨道分成 N 段只能停 N+1 档——内部 0..N 整数步进（原生 step 锁死拖动与键盘），读取映射回真实区间，轨道下自动加 N+1 个点标位；onChange / onInput 收到的都是映射后的数值。
- `createPathInput({value, placeholder, onBrowse, ...})`：`dlg-input` + 「浏览」按钮。core 不碰后端——`onBrowse(control)` 由调用方注入（闭包里拿 mode/filters 调 Wails 文件对话框，把结果写回 `control.value`）；没传 `onBrowse` 按钮禁用，不给「点了没反应」的假按钮留位置。

配套组件：可过滤下拉 `core/combo-select.js` 的 `createComboSelect`（面板 body 挂载 + `placePopover` 视口钳制，外点/Esc 走 overlay-stack；过滤复用 `completion.js` 的 `scoreMatch`，副标题命中降 200 分）、胶囊徽标 `core/badge.js` 的 `createBadge`（五档语义色，见 `style.css` `.mi-badge` 段）、空状态占位 `core/empty-state.js` 的 `renderEmptyState`。
