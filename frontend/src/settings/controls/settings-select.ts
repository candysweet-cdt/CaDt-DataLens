// 设置页下拉接线：静态声明与动态表单共用 core 的下拉浮层。
import {mountStaticSelects, refreshSelect} from '../../core/ui/controls/select-dropdown.ts';

export function createSettingsSelect() {
    return {enhanceSetSelects: mountStaticSelects, enhanceSelect: refreshSelect};
}
