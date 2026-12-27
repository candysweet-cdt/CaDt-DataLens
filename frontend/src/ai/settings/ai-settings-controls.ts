// 用量查询、余额行、胶囊和两个 body 浮层的共同生命周期。跨域命令仍由宿主裁决。
import {createAISettingsMenus, type AISettingsMenusDeps as Menus} from './ai-settings-menus.ts';
import {createAIUsageQuota} from '../usage/ai-usage-quota.ts';
import {createAIUsageRender} from '../usage/ai-usage-render.ts';
import {fillEntryForAccount} from './ai-catalog-context.ts';

type UsageView = Parameters<typeof createAIUsageRender>[0];
type Handle = ReturnType<Menus['handles']['getUsageHandle']>;
export type AISettingsControlsDeps = {
    surface: Pick<Menus, 'el' | 'panel' | 'opt' | 'modelCatalog' | 'showContextMenu' | 'currentSession' | 'getConfig' | 'view'> & {
        settings: Menus['settings'] & ReturnType<UsageView['getSettings']>;
    };
    commands: Pick<Menus, 'layout' | 'permission' | 'worktree' | 'sessionActions' | 'cross' | 'dialogs'>;
    models: Pick<Menus['modelList'], 'save' | 'refreshPane' | 'renderList' | 'status'>;
    quota: {
        backend: Parameters<typeof createAIUsageQuota>[0]['backend'];
        sessionModelRef: UsageView['sessionModelRef'];
        refreshUsageLine: Menus['usage']['refreshLine'];
        flash: (text: string) => void;
    };
};

export function createAISettingsControls(deps: AISettingsControlsDeps) {
    const {el, panel, opt, settings, modelCatalog, showContextMenu, currentSession, getConfig, view} = deps.surface;
    const {layout, permission, worktree, sessionActions, cross, dialogs} = deps.commands;
    const {backend, sessionModelRef, refreshUsageLine, flash} = deps.quota;
    let modelListPickerEl: HTMLElement | null = null;
    let usagePopoverEl: HTMLElement | null = null;
    let modelListStackHandle: Handle = null;
    let usagePopStackHandle: Handle = null;
    let disposed = false;

    // 账号额度查询管线（ai-usage-quota.js）：缓存 + Worker 沙箱提取 + 自动刷新节流。
    // 配置弹窗（ai-settings-dialog 的 usageMod）与模型卡余额行经 ctx.usageQuota 惰性触达。
    const usageQuotaMod = createAIUsageQuota({
        backend,
    });
    function usageQuota() {
        return usageQuotaMod;
    }
    // 用量渲染（phase5 C1 拆到 usage/ai-usage-render.js）：胶囊状态经 deps getter 注入。
    const usageRender = createAIUsageRender({
        pillEl: () => el.quotaPill,
        pillTextEl: () => el.quotaPillText,
        currentSession: () => currentSession(),
        sessionModelRef: (session: any) => sessionModelRef(session),
        getSettings: () => settings,
        usageQuota: () => usageQuota(),
    });
    const renderQuotaPill = (...args: Parameters<typeof usageRender.renderQuotaPill>) => usageRender.renderQuotaPill(...args);

    const menusMod = createAISettingsMenus({
        el, panel, settings, opt, modelCatalog, showContextMenu, currentSession, getConfig, view,
        layout, permission, worktree, sessionActions, cross, dialogs,
        modelList: {
            anchor: () => opt.models,
            // 新增条目回填带账号上下文：v2 开启时按账号协议与 catalogPlatform 解析，未知字段不覆盖。
            fill: (entry, id, profile) => { fillEntryForAccount(modelCatalog, profile as any, entry, id); },
            save: deps.models.save,
            refreshPane: deps.models.refreshPane,
            renderList: deps.models.renderList,
            status: deps.models.status,
        },
        usage: {
            query: (profile: any) => usageQuota().queryAccountUsage(profile, {force: true}),
            refreshLine: (profile: any) => {
                if (!disposed && typeof refreshUsageLine === 'function') refreshUsageLine(profile);
            },
            refreshPill: () => { if (!disposed) renderQuotaPill(); },
        },
        handles: {
            getUsageEl: () => usagePopoverEl,
            setUsageEl: (next) => { usagePopoverEl = next; },
            getUsageHandle: () => usagePopStackHandle,
            setUsageHandle: (next) => { usagePopStackHandle = next; },
            getModelListEl: () => modelListPickerEl,
            setModelListEl: (next) => { modelListPickerEl = next; },
            getModelListHandle: () => modelListStackHandle,
            setModelListHandle: (next) => { modelListStackHandle = next; },
        },
    });

    // 用量查询（cc-switch 式）：走 ai-usage-quota 管线（官方白名单 / 脚本模板统一入口），
    // 结果写缓存后由余额行 / 明细弹层消费；调用方不区分模板类型。
    async function queryUsageForAccount(profile: any, anchor: any) {
        // 锚点必须在 await 前同步捕获：事件对象的 currentTarget 派发结束即置 null。
        // anchor 可能是事件（余额行 / 胶囊点击）或直接的 DOM 元素（弹层「重新查询」按钮）。
        const target = anchor && (anchor.currentTarget || (anchor.getBoundingClientRect ? anchor : null));
        if (!target) {
            flash('正在查询「' + (profile.name || '账号') + '」用量…');
        }
        const snapshot = await usageQuota().queryAccountUsage(profile, {force: true});
        if (disposed) return snapshot;
        menusMod.showUsagePopover(profile, snapshot, target);
        // 查询完成原地重画账号卡余额行：复用按钮节点，不动弹层锚点；
        // 只刷 composer 胶囊的话，设置页账号卡会停在旧数值，直到切换账号 / 重进页面才更新。
        if (typeof refreshUsageLine === 'function') refreshUsageLine(profile);
        // 刷新胶囊（当前会话若绑定了该账号，数值即时更新）
        renderQuotaPill();
        return snapshot;
    }

    function dispose() {
        if (disposed) return;
        disposed = true;
        menusMod.closeUsagePopover();
        menusMod.closeModelListPicker();
    }
    return {menusMod, renderQuotaPill, queryUsageForAccount, usageQuota, dispose};
}
