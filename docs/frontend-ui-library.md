# DataLens 公共 UI：入口、约束与验收

适用于仓内 Wails + TypeScript 前端。不发布 npm 包，不要求把已有页面一次重写。静态 HTML 留语义挂载点，新增交互控件从 `frontend/src/core/ui/public.ts` 导入；不要从实现文件深引，也不要把旧 `core/ui-kit.ts` 当成新的出口。

## 新控件怎么写

```ts
import {Button, IconButton, createSelect, openModal} from '../core/ui/public.ts';

const trigger = Button({label: '预览', size: 'sm'});
const format = createSelect({
    options: [{value: 'text', label: 'Text'}, {value: 'json', label: 'JSON'}],
    attrs: {'aria-label': '查看格式'},
});
const refresh = IconButton({icon: 'refresh', accessibleName: '刷新预览'});
trigger.addEventListener('click', () => {
    const cancel = Button({label: '取消'});
    const dialog = openModal({
        id: 'format-preview', mask: 'auto', initialFocus: cancel, restoreFocus: true,
    }, {title: '查看格式', body: format.element, footer: [cancel]});
    cancel.addEventListener('click', dialog.close);
});
```

- 按钮返回原生 `HTMLButtonElement`，默认 `type="button"`。文本按钮用 `Button/createButton`，选填 `variant: 'primary' | 'danger'`、`size: 'sm'`、`icon`。图标按钮用 `IconButton/createIconButton`，必须给非空 `accessibleName`，默认同步为提示；可另传 `tip`。危险操作用 `tone: 'danger'`，按钮本身不负责业务确认。布局类通过 `className` 追加，不覆盖基类。
- 单行、多行、数值、复选、开关、路径、滑块、单选分别用 `createInput/createTextarea/createNumber/createCheckbox/createSwitch/createPathInput/createSlider/createSelect`。业务单选只挂 `element`，读取 `control`，更新选项用 `setOptions`；不要从 `select/select.ts` 引用底层同名函数。
- 需要保留领域外观（例如会话行、工具卡）时，用 `appearance: 'plain'` 只取消默认按钮外观：按钮仍是原生，并须保留键盘焦点提示。
- 简单的行内操作菜单用 `openActionMenu`：由公共弹层栈处理退出，负责首项焦点、方向键和回焦；多级上下文菜单继续走宿主注入，不对业务公开菜单服务。
- 其他出口：`createComboSelect`、`createMultiSelect`、`createSegmentedControl`、`createBadge`、`renderEmptyState`、`createProgressBar`。筛选菜单挂在 body 上，页面卸载时调 `dispose()`，临时收起仍能调 `close()`；分段控件沿用 `destroy()`。
- 模态框走 `createModal/openModal`。Esc 由每窗口已有弹层栈分发，不在页面再装全局监听。需回焦的页面打开时传 `restoreFocus: true`，关闭时不会从另一个已经获焦的界面抢走焦点。撤销、关闭、Esc 都不能执行确认分支，异步保存失败保留表单。
- 叶子实现允许创建原生控件，禁止回引公共入口或反向依赖业务、Wails、应用状态。上下文菜单存储、剪贴板、权限、后端调用不经这个入口导出。已有旧版 `ui-kit` 和专有编辑器、终端的原生适配继续工作，不给整个业务目录豁免。

## 已入库的交互组件（40 项）

以下标识与「帮助 → 组件交互评测…」对应。生产业务通过 `frontend/src/core/ui/public.ts` 按需导入。评估样例是对照，不是产品代码；不要从 `frontend/lab` 引用样例或样式。

| 分组 | 评估项 | 公共入口 |
| --- | --- | --- |
| 视觉与手势 | `lightbox` | `createFlightLightbox` |
| 视觉与手势 | `show-more` | `createShowMore` |
| 视觉与手势 | `blur-up-image` | `createProgressiveImage` |
| 视觉与手势 | `logo-marquee` | `createLogoMarquee` |
| 视觉与手势 | `text-reveal` | `createTextReveal` |
| 视觉与手势 | `slider-detents` | `createDetentSlider` |
| 视觉与手势 | `swipe-deck` | `createSwipeDeck` |
| 排序、预览与指标 | `reorder-list` | `createReorderList` |
| 排序、预览与指标 | `long-press` | `createLongPressPreview` |
| 排序、预览与指标 | `sortable-table` | `createSortableTable` |
| 排序、预览与指标 | `filter-grid` | `createFilterGrid` |
| 排序、预览与指标 | `value-flash` | `createValueFlash` |
| 排序、预览与指标 | `segment-meter` | `createSegmentMeter` |
| 排序、预览与指标 | `heat-cells` | `createHeatCells` |
| 排序、预览与指标 | `quota-ring` | `createQuotaRing` |
| 滚动、导航与加载 | `sticky-header` | `attachStickyHeader` |
| 滚动、导航与加载 | `reading-progress` | `createReadingProgress` |
| 滚动、导航与加载 | `scroll-spy` | `createScrollSpy` |
| 滚动、导航与加载 | `snap-carousel` | `createSnapCarousel` |
| 滚动、导航与加载 | `hide-on-scroll` | `attachHideOnScroll` |
| 滚动、导航与加载 | `accordion` | `createAccordion` |
| 滚动、导航与加载 | `tabs` | `createTabs` |
| 滚动、导航与加载 | `segmented-control` | `createSegmentedChoice` |
| 滚动、导航与加载 | `new-items-pill` | `createNewItemsPill` |
| 滚动、导航与加载 | `progress-bar` | `createProgressHandoff` |
| 滚动、导航与加载 | `streaming-text` | `createStreamingText` |
| 滚动、导航与加载 | `load-more` | `createLoadMore` |
| 滚动、导航与加载 | `skeleton-swap` | `createSkeletonSwap` |
| 输入与操作反馈 | `spring-switch` | `createSpringSwitch` |
| 输入与操作反馈 | `number-stepper` | `createNumberStepper` |
| 输入与操作反馈 | `shortcut-keys` | `createShortcutKeys` |
| 输入与操作反馈 | `copy-button` | `createCopyButton` |
| 输入与操作反馈 | `loading-button` | `createLoadingButton` |
| 输入与操作反馈 | `hold-to-confirm` | `createHoldToConfirm` |
| 输入与操作反馈 | `like-burst` | `createLikeBurst` |
| 输入与操作反馈 | `ripple` | `createRipple` |
| 输入与操作反馈 | `icon-morph` | `createIconMorph` |
| 输入与操作反馈 | `press-depth` | `createPressDepth` |
| 输入与操作反馈 | `reaction-bar` | `createReactionBar` |
| 输入与操作反馈 | `status-tag` | `createStatusTag` |

- 将调用者的节点、数据、文案、状态和业务回调注入组件。排序回调提供新顺序，调用者决定何时持久化；复制、翻页等异步操作由调用者提供，不把后台或权限服务移入 UI。
- 页签切换或宿主卸载时，按返回值清理组件的监听、计时、观察器和弹层。不要仅删除带生命周期的组件 DOM。
- 新版图像灯箱从来源缩略图展开；新版列表拖拽保留评估版的交互。旧的 `createImageLightbox`、`createDragReorder`、`createSegmentedControl`、`createProgressBar` 继续兼容，按业务需要逐处迁移。
- `createDragReorder` 内核提供可选体验层（默认关闭，业务逐处 opt-in）：`keyboard`（Space/Enter 拾起、方向键 / Home / End 移动、Esc / Tab / 失焦取消、`role="status"` 播报，开启时给非原生可聚焦手柄补 `tabindex`）、`pointer`（Pointer Capture 拖动，仅单容器，开启后不再设 `draggable`，跨容器仍走 HTML5）、`settle`（松手后的 FLIP 落位过渡）。标签条等跨容器场景不开 `pointer`。
- `createImageLightbox` 的 `open` 第四参支持 `{origin}`（来源缩略图元素）：传入后大图从缩略图原位展开、关闭时缩回原位（复用 `interaction-motion-geometry.ts` 的飞行几何，裁剪限定在灯箱宿主面板内，不越出面板；减少动态效果 / 来源脱离或不可见时直接退回打开，不播动画）；不传时与旧行为一致。飞行实现独立在 `core/ui/image-lightbox-flight.ts`。
- `createShowMore`（`show-more`）已接入 AI 面板用户超长消息折叠（`ai/chat/ai-user-fold.ts`）；`createShowMore` 的 `reflow` 在无布局/无样式环境（单测桩）安静跳过、`ResizeObserver` 缺失不抛错。
- `createCopyButton` / `createLoadingButton` 支持 `iconOnly: true`（仅显示状态图标、不渲染可见文字；`label` 作 `aria-label` 与缺省 `tip`，状态经 `aria-label` 与隐藏 `.uia-live` 文本播报）与 `className` / `appearance: 'plain'` 透传；已用于 AI 回复代码块复制按钮（`ai/tools/ai-tool-cards.ts`，保留 `.ai-code-copy` 样式类）。
- `styles/app.css` 统一接入组件主题样式；依赖现有 DataLens 令牌、原生浏览器 API 与公共控件。不要从实现文件深引，也不要复制评估样式到业务页。

```ts
import {createReorderList} from '../core/ui/public.ts';

const queue = createReorderList({
    label: '任务顺序',
    items: [{id: 'scan', label: '扫描'}, {id: 'review', label: '校验'}],
    onChange: (items) => saveOrder(items.map(item => item.id)),
});
host.append(queue.element);
// 外部数据更新时 queue.update(items)；宿主卸载时 queue.dispose()。
```

发布前验证可运行 `npm run test:ui-interactions`；原生 Windows 验证入口是 `node test/smoke/ui-interaction-wails.mjs`（在 `frontend` 下）。

## 怎么验证

在 `frontend` 运行：

```powershell
npm run typecheck
npm run typecheck:test
npm run arch:check
node --test test/core/ui-boundary.test.ts test/core/ui-consumers.test.ts test/ai/ai-schedule-page.test.ts
node scripts/check-ui.ts --all
npm test
```

- 正常开发只查相对 Git 基点的新增和变更，含未跟踪源文件；`--all` 用相同规则盘点全量。默认本地对照 `HEAD`；检查已提交的整条分支要给目标引用，例如 `$env:UI_BASE_REF = 'origin/master'`，检查完移除该环境变量。仓库须已有目标及共同历史。无共同历史时先补齐检出，不能重刷工作区当基线。
- `scripts/arch-check.mjs` 和 `test:ui-core` 均执行 `scripts/check-ui.ts`，所以已有 `tools/check.ps1` 第 2、4 步都会检查。CI 用目标分支或基点 SHA，自动识别 GitHub PR 基分支、push 事件原 SHA、GitLab MR/推送基点；未识别时由 CI 提供 `UI_BASE_REF`，缺少基点直接失败。没有改远端分支保护。
- 浏览器测试使用临时独立配置、合成数据和模拟后端，不连接真实 Redis、HTTP、模型或 Wails。自动检测 Chrome/Edge/Chromium，也可设置 `UI_CHROMIUM` 为可执行文件路径。找不到时仅本地可跳过；CI 必须安装浏览器。类型与 AST 检查不需要浏览器。

## 为什么不能删一处、再造一处

`test/_helpers/ui-scan.ts` 用 TypeScript AST 和 HTML 标签扫描裸建控件、DOM 工厂别名、模板、伪按钮、绕开公共弹层、深层依赖与入口回环。按 **相对路径、规则、所属符号、归一化节点摘要、出现次数** 逐个比对，不按总量抵扣。行号只为定位。复制、改名、换文件或删 A 加 B 都不能挪用旧额度。旧代码与新代码统一用当前扫描器解析，基线来自 Git 合并基点，不接受同提交里改一份数字表自放行。

`scripts/ui-native-permits.json` 默认空。确需原生适配，先由独立评审确认文件、符号、摘要、最大次数和原因，登记 `file/owner/rule/digest/count/reason`；只接受 `raw-control`，不支持通配目录。只有目标基点和工作区都存在的同一条许可才会生效。迁移先给旧→新对应关系和复核人，不因挪目录整体重建旧债。扫描是保守的静态规则，无法证明任意运行时拼接的 DOM；命中项是审查点数，不是缺陷个数。

## 分阶段验收与回退边界

1. **U1**：`core/ui/button.ts`、`core/ui/public.ts` 和定时任务宽表四项操作。通过 `createAISchedule().mountSchedules` 验名称、焦点、启停、停用试跑、上下文与确认删除。窄列表和旧 `ui-kit` 未改。回退界面时只回退该页替换及配套断言；群聊等已使用公共入口，不可直接删入口。
2. **U2**：扫描器、增量脚本、`arch-check` 调用、`test:ui-core` 清单和边界测试。若误报优先补正反例并改规则，不挪预算；不要覆盖同一清单里其他人新增的测试。
3. **U3**：依次为 `orchestration/orchestration-ui.ts`，`db/views/db-redis-view.ts` 与 `db-modal.ts`，`devtools/http/http-page.ts`。可逐页回退，并保留公共 API。编排验证四种退出路径与真实主题对比度；Redis 验只读、重读后编辑最新值、TTL 和预览二次确认；HTTP 验菜单、字段与 URL 联动、环境回填、异步失败重试、卸载清理。存量看板专用布局、定时任务窄列表等继续分批处理。
