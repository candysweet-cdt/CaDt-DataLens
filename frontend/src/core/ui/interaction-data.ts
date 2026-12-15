// 通用数据展示与手势 API。样式由应用样式入口集中引入；无运行时演示或全局服务。
// update 接收新数据；dispose 取消进行中的交互并移除组件。
export {createReorderList, type ReorderListItem, type ReorderListOptions} from './interaction-data-reorder.ts';
export {createLongPressPreview, type LongPressPreviewOptions} from './interaction-data-hold.ts';
export {createSortableTable, createFilterGrid, type SortableTableColumn, type SortableTableOptions,
    type FilterGridOptions} from './interaction-data-views.ts';
export {createValueFlash, createSegmentMeter, createQuotaRing, createHeatCells,
    type ValueFlashOptions, type SegmentMeterOptions, type QuotaRingOptions,
    type HeatCell, type HeatCellsOptions} from './interaction-data-meters.ts';
