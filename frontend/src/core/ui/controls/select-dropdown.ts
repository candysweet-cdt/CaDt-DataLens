// select-dropdown.ts：旧单选下拉入口（P2 起为兼容壳）。
//
// 实现已并入 core/ui/select/：纯函数在 select-model.ts，渲染在 select-dom.ts，
// 控制器在 select.ts，原生 select 桥接在 select-native.ts。本文件只保留导出面，
// 签名与语义不变——62 处静态 data-app-select、约 63 处 createSelect() 调用点、
// 以及 test/settings/settings-select.test.ts 都从这里导入，P5 去影子后一并删除。
//
// 为什么保留这个文件而不是直接改调用方：接入点 125 个，改动面必须锁在实现层内部。

export {
    SELECT_LIMITS as SS_POP_LIMITS,
    SELECT_WIDEN_DEFAULT as SS_POP_WIDEN_DEFAULT,
} from '../select/select-types.ts';
export type {SelectWidthOptions as SSPopWidthOptions} from '../select/select-types.ts';
export {
    computePanelWidth as computePopWidth,
    computePanelGeometry as computePopGeometry,
    optionLabelParts,
    widenRatioOf,
} from '../select/select-model.ts';
export {attachSelectDropdown, mountStaticSelects, refreshSelect, configureSelectSearch} from '../select/select-native.ts';
