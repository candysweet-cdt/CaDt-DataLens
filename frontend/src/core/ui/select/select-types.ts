// select-types.ts：统一下拉的类型面（选项、参数、控制器、变更快照）。
// 只放类型与默认值常量，不引 DOM、不引业务模块——model / dom / controller 三层都从这里取。
//
// 选项模型的设计取舍：
//   · value 是唯一键（内部一律 String() 归一），不设 id——现有多选的值已是
//     `account.id + '|' + entry.id` 复合键，再引 id 会出现「双键谁做唯一性」的歧义；
//   · data 挂调用方负载（modelRef / account 对象等），随 selectedItems 原样带回，
//     调用方不必回头查表；
//   · icon 存图标名（core/icons.ts 的 ICONS 键），不存 SVG 源码——体积、主题跟随、
//     16 网格一致性与「不接受调用方注入 HTML」四条理由见设计稿 §3。

/** 值键一律字符串，与现有 sel.value / multi-select 的 value 口径一致。 */
export type SelectValue = string;

export interface SelectOption {
    /** 唯一键，必填。 */
    value: SelectValue;
    /** 显示名；缺省 = value。 */
    label?: string;
    /** 副标题（原 data-subtitle / combo 的 sub），屏幕上可见，参与默认搜索。 */
    desc?: string;
    /** 分组名；空串 = 无组头。 */
    group?: string;
    /** 图标名（core/icons.ts 的 ICONS 键，如 'globe'），非 SVG 源码。 */
    icon?: string;
    /** 品牌图标键（core/ai-settings/provider-icons.ts 的 PROVIDER_ICONS 键），优先于 icon。 */
    brandIcon?: string;
    /** 行尾角标（「默认」「已失效」…），不参与搜索。 */
    badge?: string;
    disabled?: boolean;
    /** 搜索别名，不进 UI；只在 searchScope='extended' / 'all' 时参与。 */
    keywords?: string[];
    /** 调用方负载，原样带回。 */
    data?: unknown;
}

/** 简写：'a' 等价于 {value:'a', label:'a'}。 */
export type SelectOptionInput = SelectOption | string;

/** 一次变更的完整快照。单选也是数组（长度 0 或 1），调用方不必分支。 */
export interface SelectChange {
    values: SelectValue[];
    /** 按 items 顺序排列的完整对象。 */
    items: SelectOption[];
    added?: SelectValue;
    removed?: SelectValue;
    /** 'api' = setValue/setValues 触发，用于区分回填与用户操作。 */
    source: 'user' | 'api';
}

/**
 * 搜索范围：
 *   · visible  —— label（缺省回退 value）+ desc + group，严格「所见即所得」（默认）
 *   · extended —— 再加 keywords（别名，屏幕上不可见）
 *   · all      —— 再加 value（内部键，只留给调试）
 * data 永不参与索引。
 */
export type SelectSearchScope = 'visible' | 'extended' | 'all';

/** 弹层相对触发器的水平对齐；auto 的判定见 select-model.resolveAlign。 */
export type SelectAlign = 'start' | 'end' | 'auto';

export interface SelectSearchFn {
    (query: string, opt: SelectOption): number | false;
}

export interface SelectOptions {
    // —— 数据与初值 ——
    items?: SelectOptionInput[];
    /** 单选初值。 */
    value?: SelectValue;
    /** 多选初值（multiple 时优先于 value）。 */
    values?: SelectValue[];

    // —— 模式开关（正交，可自由组合） ——
    multiple?: boolean;
    /** 'auto' = 候选超过 searchThreshold 才出搜索框。 */
    searchable?: boolean | 'auto';
    searchThreshold?: number;
    searchPlaceholder?: string;
    search?: SelectSearchFn;
    searchScope?: SelectSearchScope;
    groupBy?: (opt: SelectOption) => string;

    // —— 多选约束 ——
    maxSelected?: number;
    minSelected?: number;
    /** 脚注加「全选当前结果」。 */
    selectAll?: boolean;
    /** 默认 = !multiple。 */
    closeOnPick?: boolean;

    // —— 触发器 ——
    /** 单选空值文案。 */
    placeholder?: string;
    /** 多选空选文案。 */
    emptyLabel?: string;
    countLabel?: (count: number, picked: SelectOption[]) => string;
    variant?: 'default' | 'compact';
    id?: string;
    className?: string;
    /** 触发器的补充属性（aria-* 等）。 */
    attrs?: Readonly<Record<string, string | number | boolean>>;
    /** 只作 aria-label；统一下拉不挂任何 data-tip（控件与选项都不出 tooltip）。 */
    title?: string;
    disabled?: boolean;

    // —— 面板 ——
    emptyText?: string;
    maxHeight?: number;
    minWidth?: number;
    /** 对应 data-pop-widen / data-pop-widen-max：允许弹层比触发器宽。 */
    widen?: boolean | number;
    panelWidth?: 'trigger' | 'content' | number;
    /** 弹层宽度 = 触发器宽度 × 该倍率（固定值，不按内容收缩）；优先于 widen。 */
    widthRatio?: number;
    align?: SelectAlign;
    /** 选项图标边长，默认 12（与 .ss-check 一致）。 */
    iconSize?: number;
    /** 品牌图标渲染器（业务注入）；未注入时 brandIcon 静默不渲染。 */
    brandIconRenderer?: (name: string, size: number) => string;

    // —— 生命周期 ——
    onChange?: (ev: SelectChange) => void;
    onOpen?: () => void;
    onClose?: () => void;
}

/**
 * 控制器。element 挂进布局，control 是原生影子（P0–P4 保兼容，P5 换墓碑）。
 * 值真源是内部集合，setValue/setValues 是唯一写入口。
 */
export interface SelectControl {
    element: HTMLElement;
    control: HTMLSelectElement;
    readonly value: SelectValue | null;
    readonly values: SelectValue[];
    readonly selectedItems: SelectOption[];
    setValue(v: SelectValue | null): void;
    setValues(vs: SelectValue[]): void;
    setItems(items: SelectOptionInput[]): void;
    setDisabled(disabled: boolean): void;
    /** 运行时配置搜索框与品牌图标渲染器（静态 select 不改 HTML 声明时使用）。 */
    configure(opts: {
        searchable?: boolean | 'auto';
        placeholder?: string;
        scope?: SelectSearchScope;
        brandIconRenderer?: (name: string, size: number) => string;
    }): void;
    open(): void;
    close(): void;
    destroy(): void;
}

/** 面板几何约束（间距 / 边距 / 高度与宽度下限），与旧 select-dropdown 同值。 */
export interface SelectLimits {
    gap: number;
    edge: number;
    maxHeight: number;
    minWidth: number;
}

export interface SelectRect {
    width: number;
    height: number;
    left: number;
    top: number;
    right: number;
    bottom: number;
}

export interface SelectViewport {
    width: number;
    height: number;
}

/** 宽度策略：contentWidth = 量到的内容自然宽度；widenRatio = 允许超宽的倍数上限（≤1 视为不允许）。 */
export interface SelectWidthOptions {
    contentWidth?: number;
    widenRatio?: number;
    /** 固定宽度（像素）；给了就压过 widen 的「按内容、上限」语义。 */
    fixedWidth?: number;
    align?: SelectAlign;
}

/** 浮层几何约束默认值：与 select-dropdown.SS_POP_LIMITS 逐值一致。 */
export const SELECT_LIMITS: SelectLimits = Object.freeze({gap: 6, edge: 8, maxHeight: 320, minWidth: 160});

/** 允许超宽时的默认倍数（相对触发器宽度）。 */
export const SELECT_WIDEN_DEFAULT = 1.5;

/** 搜索框自动出现的候选数阈值。 */
export const SELECT_SEARCH_THRESHOLD = 8;

/** 图标边长默认值，与 .ss-check 一致。 */
export const SELECT_ICON_SIZE = 12;
