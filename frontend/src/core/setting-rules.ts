// core/setting-rules.ts：可写设置项的 schema 白名单（main.js 拆分 MB12）。
// app_control get_settings_tree / set_setting 反射用；纯数据零依赖。

export const APP_SETTING_RULES = {
    autoSave: {type: 'bool'},
    showSidebar: {type: 'bool'},
    alwaysOnTop: {type: 'bool'},
    codeWrap: {type: 'bool'},
    scrollStyle: {type: 'enum', values: ['standard', 'swift', 'brisk', 'off']},
    codeGuides: {type: 'bool'},
    treeGuides: {type: 'bool'},
    treeCounts: {type: 'bool'},
    mdLineNumbers: {type: 'bool'},
    mdScrollSync: {type: 'bool'},
    readOnlyMode: {type: 'bool'},
    fixedKeys: {type: 'bool'},
    treeRefreshInterval: {type: 'enum', values: [0, 1, 2, 3, 5, 10]},
    showCadDir: {type: 'bool'},
    sidebarFont: {type: 'number', min: 10, max: 20},
    editorFont: {type: 'number', min: 10, max: 24},
    editorLineHeight: {type: 'number', min: 1.2, max: 2},
    treeExpandDefault: {type: 'enum', values: ['expand', 'collapse']},
    openMode: {type: 'enum', values: ['tab', 'window']},
    theme: {type: 'theme'},
    codeStyle: {type: 'codeStyle'},
    iconTheme: {type: 'iconTheme'},
    sidebarWidth: {type: 'number', min: 160, max: 500},
    terminalHeight: {type: 'number', min: 120, max: 2000},
    aiPanelWidth: {type: 'number', min: 280, max: 2000},
    // 面板显示形态（aiFloatMode：停靠/全屏/悬浮）与停靠侧（aiPanelSide）**故意不在白名单**：
    // 布局形态只能由用户手动切（面板 [...] 菜单 / 设置页 / 视图菜单），AI 与任何自动化都不得改
    // （2026-11-17 用户硬规则；别为了「顺手」把 aiPanelSide 加回来）。
};
