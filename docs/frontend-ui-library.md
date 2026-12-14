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
- 其他出口：`createComboSelect`、`createMultiSelect`、`createSegmentedControl`、`createBadge`、`renderEmptyState`、`createProgressBar`。筛选菜单挂在 body 上，页面卸载时调 `dispose()`，临时收起仍能调 `close()`；分段控件沿用 `destroy()`。
- 模态框走 `createModal/openModal`。Esc 由每窗口已有弹层栈分发，不在页面再装全局监听。需回焦的页面打开时传 `restoreFocus: true`，关闭时不会从另一个已经获焦的界面抢走焦点。撤销、关闭、Esc 都不能执行确认分支，异步保存失败保留表单。
- 叶子实现允许创建原生控件，禁止回引公共入口或反向依赖业务、Wails、应用状态。上下文菜单存储、剪贴板、权限、后端调用不经这个入口导出。已有旧版 `ui-kit` 和专有编辑器、终端的原生适配继续工作，不给整个业务目录豁免。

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
