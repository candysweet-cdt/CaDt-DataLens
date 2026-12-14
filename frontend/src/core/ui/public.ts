// Approved feature-facing API. Do not re-export all of core/ui: some adapters
// own application services. Leaf modules import each other directly, never this file.
export {createButton, createButton as Button, createIconButton, createIconButton as IconButton} from './button.ts';
export type {ButtonOptions, IconButtonOptions} from './button.ts';
// This is the business control with {element, control}, not the lower-level select.
export {
    createCheckbox, createInput, createNumber, createPathInput, createSelect,
    createSlider, createSwitch, createTextarea,
} from './form-controls.ts';
export {createComboSelect} from './combo-select.ts';
export {createMultiSelect} from './controls/multi-select.ts';
export type {MultiSelectItem, MultiSelectOptions} from './controls/multi-select.ts';
export {createSegmentedControl} from './segmented-control.ts';
export type {SegmentedControl, SegmentedControlItem, SegmentedControlOptions} from './segmented-control.ts';
export {createProgressBar} from './progress.ts';
export type {ProgressBar} from './progress.ts';
export {renderEmptyState} from './empty-state.ts';
export {createBadge} from './badge.ts';
export {createModal, openModal} from './modal-shell.ts';
export type {ModalEls, ModalInstance, ModalOpenArgs, ModalOptions, ModalShell} from './modal-shell.ts';
