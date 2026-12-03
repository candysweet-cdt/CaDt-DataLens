// settings/settings-fonts.ts：界面 / 编辑器 / CJK 三张字体表（纯数据）。
//
// 原先定义在 main.ts 模块顶层，被 settings-ui、ui-shell-service、writing-mode、
// quick-switch、ai-panel-deps 等多个模块经 deps 使用。搬到 settings 域是因为它
// 是设置项的候选值，不是组合根状态；main.ts 仍是唯一的装配点。
export interface UiFontFace {
    id: string;
    name: string;
    family: string;
}

export const uiFonts: UiFontFace[] = [
    {id: 'inter', name: 'Inter', family: '"Inter"'},
    {id: 'system', name: 'Segoe UI', family: '"Segoe UI"'},
];

export const editorFonts: UiFontFace[] = [
    {id: 'jetbrains', name: 'JetBrains Mono', family: '"JetBrains Mono"'},
    {id: 'fira', name: 'Fira Code', family: '"Fira Code"'},
    {id: 'consolas', name: 'Consolas', family: 'Consolas'},
    {id: 'cascadia', name: 'Cascadia Code', family: '"Cascadia Code"'},
    {id: 'system', name: '系统等宽', family: 'Consolas, "Courier New"'},
];

export const cjkFonts: UiFontFace[] = [
    {id: 'auto', name: '跟随设置', family: '"Microsoft YaHei UI", "微软雅黑"'},
    {id: 'dengxian', name: '等线', family: '"DengXian", "等线"'},
    {id: 'simsun', name: '宋体', family: '"SimSun", "宋体"'},
    {id: 'simhei', name: '黑体', family: '"SimHei", "黑体"'},
    {id: 'kaiti', name: '楷体', family: '"KaiTi", "楷体"'},
    {id: 'fangsong', name: '仿宋', family: '"FangSong", "仿宋"'},
    {id: 'jhenghei', name: '微软正黑体', family: '"Microsoft JhengHei UI", "Microsoft JhengHei", "微软正黑体"'},
];
