// Approved feature-facing API. Do not re-export all of core/ui: some adapters
// own application services. Leaf modules import each other directly, never this file.
export {createButton, createButton as Button, createIconButton, createIconButton as IconButton, createMarkerButton} from './button.ts';
export type {ButtonOptions, IconButtonOptions} from './button.ts';
export {createPreviewLayer} from './preview-layer.ts';
export {installTooltip} from './tooltip.ts';
export {createBlockToolbar, type BlockToolbarAction} from './block-toolbar.ts';
export {bindBlockToolbarSafeHover} from './block-toolbar.ts';
// This is the business control with {element, control}, not the lower-level select.
export {
    createCheckbox, createInput, createNumber, createPathInput, createSelect,
    createSlider, createSwitch, createTextarea, setSelectOptions, configureSelectSearch,
} from './form-controls.ts';
// 程序化改写原生 select 的 value 后同步自绘下拉触发器显示（createSelect 的值真源是原生 select）。
export {refreshSelect} from './controls/select-dropdown.ts';
export {createComboSelect} from './combo-select.ts';
export {createMultiSelect} from './controls/multi-select.ts';
export type {MultiSelectItem, MultiSelectOptions} from './controls/multi-select.ts';
export {createSegmentedControl} from './segmented-control.ts';
export type {SegmentedControl, SegmentedControlItem, SegmentedControlOptions} from './segmented-control.ts';
export {createProgressBar} from './progress.ts';
export type {ProgressBar} from './progress.ts';
export {renderEmptyState} from './empty-state.ts';
export {createBadge} from './badge.ts';
export {createModal, openModal, installModalStack} from './modal-shell.ts';
export {installDialogDrag} from './dialog-drag.ts';
export type {ModalEls, ModalInstance, ModalOpenArgs, ModalOptions, ModalShell} from './modal-shell.ts';
export {createWindowContextMenu} from './window-context-menu.ts';
export {createMenuSurface, openActionMenu} from './action-menu.ts';
export type {ActionMenuItem} from './action-menu.ts';

export {attachDismissibleLayer} from './dismissible-layer.ts';
export {placePopover} from './popover-position.ts';
export {createImageLightbox} from './image-lightbox.ts';
export {createDragReorder} from './drag-reorder.ts';
export type {DragReorderHandle} from './drag-reorder.ts';

// Native shared interactions promoted from the evaluation gallery.
export {
    createFlightLightbox, createShowMore, createProgressiveImage,
    createLogoMarquee, createTextReveal, createDetentSlider,
    createSwipeDeck,
} from './interaction-motion.ts';
export {
    createReorderList, createLongPressPreview, createSortableTable,
    createFilterGrid, createValueFlash, createSegmentMeter,
    createHeatCells, createQuotaRing,
} from './interaction-data.ts';
export {
    attachStickyHeader, createReadingProgress, createScrollSpy,
    createSnapCarousel, attachHideOnScroll, createAccordion,
    createTabs, createSegmentedChoice, createNewItemsPill,
    createProgressHandoff, createStreamingText, createLoadMore,
    createSkeletonSwap,
} from './interaction-navigation.ts';
export {
    createSpringSwitch, createNumberStepper, createShortcutKeys,
    createCopyButton, createLoadingButton, createHoldToConfirm,
    createLikeBurst, createRipple, createIconMorph,
    createPressDepth, createReactionBar, createStatusTag,
} from './interaction-actions.ts';

export type {
    FlightImage, FlightLightboxOptions, ShowMoreOptions, ProgressiveSource, ProgressiveImageOptions,
    LogoMarqueeOptions, TextRevealOptions, DetentSliderOptions, SwipeDeckOptions,
} from './interaction-motion.ts';
export type {
    ReorderListItem, ReorderListOptions, LongPressPreviewOptions, SortableTableColumn, SortableTableOptions,
    FilterGridOptions, ValueFlashOptions, SegmentMeterOptions, QuotaRingOptions, HeatCell, HeatCellsOptions,
} from './interaction-data.ts';

export {mountKeyPairRecorder, refreshKeyPairRecorder, type KeyPairRecorderPair} from './key-pair-recorder.ts';
export {createConversationView,syncConversationAction,renderConversationStats,renderConversationMetrics} from './conversation-view.ts';
