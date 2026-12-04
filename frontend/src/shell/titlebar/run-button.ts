// shell/titlebar/run-button.ts：活动栏「运行」按钮的可用状态（2026-12 从 main.ts 下沉）。
//
// 两种目标：① 绑定了运行配置 → 只看配置的目标文件有没有运行配方；② 没绑定 → 看当前文件
// （二进制 / 大文件 / 没配方 / 只读都不可运行）。只读分两种提示：全局只读模式 vs 本标签
// 被锁只读——用户要知道该去哪解锁。
import {extOf} from '../../core/file-ext.ts';
import {isDocReadOnly, isTabReadOnlyLocked} from '../../core/readonly.ts';
import {activeRunConfig, RECIPES} from '../../terminal/run.ts';

export type RunButtonState = {disabled: boolean; tip: string};

/** 纯判定：按钮该不该可点、悬停提示什么。settings 是当前设置快照，file 是当前文档（可为空）。 */
export function resolveRunButtonState(settings: any, file: any): RunButtonState {
    const cfg = activeRunConfig(settings);
    if (cfg && cfg.file) {
        const targetName = String(cfg.file).replace(/\\/g, '/').split('/').pop();
        const supported = !!RECIPES[extOf(targetName)];
        return {
            disabled: !supported,
            tip: supported ? '运行配置「' + cfg.name + '」 (F5)' : '配置目标文件不支持运行：' + (targetName || cfg.file),
        };
    }
    const ro = isDocReadOnly(file, settings);
    const supported = !!file && !file.binary && !file.large && !!RECIPES[extOf(file.name || file.path)] && !ro;
    return {
        disabled: !supported,
        tip: supported || !file ? '运行当前文件 (F5)'
            : ro ? (isTabReadOnlyLocked(file) ? '本标签已只读，不执行代码' : '只读模式下不执行代码')
                 : '当前文件不支持运行',
    };
}

type RunButtonDeps = {
    /** 运行按钮（窗口形态不同时可能缺失）。 */
    button: () => {disabled: boolean; dataset: DOMStringMap} | null | undefined;
    getSettings: () => any;
    getFile: () => any;
    /** 标题栏运行配置 widget 的同步刷新；按钮存在时每次都刷。 */
    syncRunConfigWidget: () => void;
};

/** 返回同步函数：把判定结果写到按钮上。按钮不存在时什么都不做。 */
export function createRunButtonSync(deps: RunButtonDeps): () => void {
    return function syncRunButtonState(): void {
        const button = deps.button();
        if (!button) return;
        const state = resolveRunButtonState(deps.getSettings(), deps.getFile());
        button.disabled = state.disabled;
        button.dataset.tip = state.tip;
        deps.syncRunConfigWidget();
    };
}
