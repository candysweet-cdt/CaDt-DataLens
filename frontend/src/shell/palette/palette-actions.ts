// shell/palette/palette-actions.ts：命令面板的动作清单（2026-12 从 main.ts 下沉）。
//
// 清单 = 七个菜单下拉展平（进菜单即自动可搜：flattenPaletteMenuActions 递归展开 submenu）
// + 菜单外的高频动作（AI 面板 / 书签 / 阅读 / 数据工具 / Markdown 预览宽度）+ 插件命令。
// 插件命令按 category 分组进面板（面板对全部插件命令开放，不看 contexts）；when 不满足的
// 直接不出现（与内置动作 disabled 即跳过同一口径）。
import {flattenPaletteMenuActions} from './palette-model.ts';
import {commandCategoryLabel, evalCommandWhen} from '../../plugin/commands/plugin-commands-model.ts';
import {MD_PREVIEW_WIDTH_OPTIONS} from '../../core/md-preview-width.ts';

/** 面板动作：label 是「分组： 文案」，action 由面板在选中时无参调用。 */
export type PaletteAction = {label?: unknown; shortcut?: string; action?: () => unknown; [key: string]: unknown};

/** 菜单种类与面板里的分组前缀，顺序即面板里的分组顺序。 */
const MENU_KINDS: ReadonlyArray<readonly [string, string]> = [
    ['file', '文件'], ['edit', '编辑'], ['format', '格式'], ['view', '视图'],
    ['tools', '工具'], ['theme', '主题'], ['help', '帮助'],
];

/** 阅读模式控制器里本模块用到的四个入口。 */
type ReadingModeActions = {
    openBookshelf(): void;
    addBookmark(): void;
    openStatsDialog(): void;
    toggleFocus(): void;
};

type PaletteActionsDeps = {
    /** 菜单条某一下拉的条目树（shell/titlebar/menu-items.ts 的 menuItems(kind)）；取用失败按空菜单处理。 */
    menuItems: (kind: string) => any[];
    /** AI 面板槽位（未初始化为 null）：面板可追加自己的动作。 */
    getAiPanel: () => {paletteActions?: () => any[]} | null;
    toggleAIPanel(): void;
    toggleBookmark(): void;
    /** 阅读模式控制器；未初始化为 null（阅读动作随之不出现）。 */
    getReadingMode: () => ReadingModeActions | null;
    jumpBookmark(delta: number): void;
    clearCurrentDocBookmarks(): void;
    openJsonQuery(): void;
    openDiffDialog(): void;
    openSchemaValidation(): void;
    /** 宿主写入口：模块不直接改 settings（deps 面「零写宿主状态」），改完由宿主重绘并刷状态栏。 */
    setMdPreviewWidth(value: string): void;
    getPluginCommands(): any[];
    pluginCommandEnv(cmd: any): any;
    runPluginCommand(cmd: any): void;
};

/**
 * 命令面板每次打开时现算的动作清单（菜单 / 插件 / 面板状态都会变，不能缓存）。
 * @param {PaletteActionsDeps} deps
 */
export function createPaletteActions(deps: PaletteActionsDeps): () => PaletteAction[] {
    return function paletteActions(): PaletteAction[] {
        const actions: PaletteAction[] = [];
        for (const [kind, prefix] of MENU_KINDS) {
            let items: any[] = [];
            try { items = deps.menuItems(kind) || []; } catch (e) { items = []; /* 某个下拉构造失败只让它缺席，不影响其余动作 */ }
            for (const action of flattenPaletteMenuActions(prefix, items)) actions.push(action);
        }
        // 菜单外的高频动作
        actions.push({label: 'AI： 打开 / 关闭助手面板', shortcut: 'Alt+9', action: () => deps.toggleAIPanel()});
        const panel = deps.getAiPanel();
        if (panel && typeof panel.paletteActions === 'function') {
            try {
                actions.push(...panel.paletteActions());
            } catch (e) { /* 尽力而为：面板追加动作失败不该让整个命令面板打不开 */ }
        }
        actions.push({label: '书签： 切换当前行书签', shortcut: 'F11', action: deps.toggleBookmark});
        const readingMode = deps.getReadingMode();
        if (readingMode) {
            actions.push(
                {label: '阅读： 打开书籍…', action: () => readingMode.openBookshelf()},
                {label: '阅读： 添加书签', shortcut: 'Ctrl+D', action: () => readingMode.addBookmark()},
                {label: '阅读： 阅读统计', action: () => readingMode.openStatsDialog()},
                {label: '阅读： 专注模式', action: () => readingMode.toggleFocus()},
            );
        }
        actions.push({label: '书签： 跳到下一个书签', shortcut: 'F2', action: () => deps.jumpBookmark(1)});
        actions.push({label: '书签： 跳到上一个书签', shortcut: 'Shift+F2', action: () => deps.jumpBookmark(-1)});
        actions.push({label: '书签： 清除当前文档书签', action: deps.clearCurrentDocBookmarks});
        actions.push({label: '数据： JSONPath 查询…', shortcut: 'Ctrl+Shift+J', action: deps.openJsonQuery});
        actions.push({label: '数据： 比较两个已打开的文件…', action: deps.openDiffDialog});
        actions.push({label: '数据： JSON Schema 校验…', action: deps.openSchemaValidation});
        for (const [value, label] of MD_PREVIEW_WIDTH_OPTIONS) {
            actions.push({label: '设置： Markdown 预览宽度 ' + label, action: () => deps.setMdPreviewWidth(value)});
        }
        const pluginCmds = deps.getPluginCommands();
        for (const cmd of pluginCmds) {
            if (!evalCommandWhen(cmd, deps.pluginCommandEnv(cmd))) continue;
            actions.push({
                label: commandCategoryLabel(cmd) + '： ' + cmd.label,
                shortcut: cmd.shortcut ? cmd.shortcut.label : '',
                action: () => deps.runPluginCommand(cmd),
            });
        }
        return actions;
    };
}
