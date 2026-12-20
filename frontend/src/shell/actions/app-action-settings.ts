// shell/app-action-settings.ts：app_control 面板/主题/设置动作（main.js 拆分 MB7e）。
// toggle_ai_panel / toggle_fullscreen / toggle_always_on_top / set_theme / open_settings /
// open_app_page / set_setting / get_settings_tree / set_setting_row / cognition_toggle /
// request_desktop_control 十一个 case 的执行体，从 runAppAction 的 switch 迁入。
// set_setting_row / cognition_toggle 的审批通道走 ctx.requestActionApproval（runAppAction 透传），
// set_setting_row 的权限档走 ctx.scope（开机自启等按档路由的行）。
import {APP_PAGES} from '../../core/app-pages.ts';
import {APP_SETTING_RULES} from '../../core/setting-rules.ts';
import {themeRegistry} from '../../core/theme/theme-registry.ts';
import {CODE_STYLE_AUTO} from '../../settings/controls/code-styles.ts';
import {buildActionApprovalSpec} from '../../core/action-approval-spec.ts';
type AnyFn = (...args: any[]) => any;
type AppSettingsDeps = {
    buildSettingsTree: AnyFn; settingsRowSnapshot: AnyFn; coerceSettingsValue: AnyFn;
    describeSettingsValue: AnyFn; describeSettingsInput: AnyFn; applySettingsValue: AnyFn;
    findSettingsRow: AnyFn; openSettingsAtRow: AnyFn; openSettings: AnyFn; setIconTheme: AnyFn;
    setTheme: AnyFn; toggleFullscreen: AnyFn; toggleAlwaysOnTop: AnyFn; openAppPageTab: AnyFn;
    assertAppPageId: AnyFn; applySettings: AnyFn;
    aiPanel: () => any; settings: () => Record<string, any>; rtFullscreen: () => boolean;
    setSetting: (key: string, value: any) => void;
    /** 按权限档路由的行（开机自启）：返回 deny / approve / direct；其余行返回 null，走「低风险直接、中/高风险审批」。 */
    settingRowRoute: (id: string, scope: any) => 'deny' | 'approve' | 'direct' | null;
    /** 惰性行（系统状态按需加载、保存异步落定）：读 / 写设置树前 load，写入后 settled 再回读。 */
    lazySettingRows: { load: () => Promise<void>; settled: () => Promise<void> };
};

export function createAppSettingsActions(deps: AppSettingsDeps): Record<string, (p: any, ctx: any) => any> {
    return {
        toggle_ai_panel: (p, ctx) => {
            if (!deps.aiPanel()) throw new Error('AI 面板未初始化');
            if (p.open == null) deps.aiPanel().toggle();
            else deps.aiPanel().open(!!p.open);
            return {aiPanel: {open: !!(deps.aiPanel().isOpen && deps.aiPanel().isOpen())}};
        },
        toggle_fullscreen: async (p, ctx) => {
            await deps.toggleFullscreen();
            return {fullscreen: !!deps.rtFullscreen()};
        },
        toggle_always_on_top: (p, ctx) => {
            deps.toggleAlwaysOnTop();
            return {alwaysOnTop: !!deps.settings().alwaysOnTop};
        },
        set_theme: (p, ctx) => {
            if (!p.theme) throw new Error('set_theme 需要 theme');
            deps.setTheme(String(p.theme));
            return {theme: deps.settings().theme};
        },
        open_settings: (p, ctx) => {
            const pane = String(p.pane || 'general').trim() || 'general';
            const rowId = String(p.row || '').trim();
            if (rowId) {
                const row = deps.findSettingsRow(rowId);
                if (!row) throw new Error('找不到设置行 id：' + rowId + '（先用 get_settings_tree 取 id）');
                deps.openSettingsAtRow(row.pane, row.rowEl || row.control);
                return {opened: row.pane, row: row.id, title: row.title};
            }
            deps.openSettings(pane);
            return {opened: true, pane};
        },
        open_app_page: (p, ctx) => {
            const pageId = deps.assertAppPageId(String(p.page_id || '').trim()); // 纯 id；宿主按当前工作区解析
            const doc = deps.openAppPageTab(pageId);
            if (!doc) throw new Error('未知应用页面 id「' + pageId + '」。可用：' + APP_PAGES.map((page) => page.id).join(', '));
            return {opened: true, page_id: pageId, id: doc.id};
        },
        set_setting: (p, ctx) => {
            const key = String(p.key || '').trim();
            const rule = (APP_SETTING_RULES as Record<string, any>)[key];
            if (!rule) {
                throw new Error('不支持设置「' + key + '」。可写键：' + Object.keys(APP_SETTING_RULES).join(', '));
            }
            let value = p.value;
            if (rule.type === 'bool') {
                value = !!value;
            } else if (rule.type === 'number') {
                value = Math.round(Number(value));
                if (!Number.isFinite(value) || value < rule.min || value > rule.max) {
                    throw new Error(key + ' 需要数字 ' + rule.min + '–' + rule.max);
                }
            } else if (rule.type === 'enum') {
                const num = Number(value);
                const match = rule.values.some((v: any) => v === value) || (typeof value === 'string' && value !== '' && rule.values.includes(num));
                if (!match) throw new Error(key + ' 仅支持：' + rule.values.join(' / '));
                value = typeof rule.values[0] === 'number' ? num : value;
            } else if (rule.type === 'theme') {
                value = String(value || '').trim();
                if (!themeRegistry.hasUiTheme(value)) {
                    throw new Error('theme 仅支持：' + themeRegistry.listUiThemes().map((theme: any) => theme.id).join(' / '));
                }
            } else if (rule.type === 'codeStyle') {
                value = String(value || CODE_STYLE_AUTO);
                if (!themeRegistry.hasCodeTheme(value) && value !== CODE_STYLE_AUTO) {
                    throw new Error('codeStyle 仅支持：auto / ' + themeRegistry.listCodeThemes().map((style) => style.id).join(' / '));
                }
            } else if (rule.type === 'iconTheme') {
                value = String(value || '').trim();
                if (!themeRegistry.hasIconTheme(value)) {
                    throw new Error('iconTheme 仅支持：' + themeRegistry.listIconThemes().map((theme: any) => theme.id).join(' / '));
                }
            }
            if (key === 'theme') {
                deps.setTheme(value);
                return {key, value: deps.settings().theme};
            }
            if (key === 'iconTheme') {
                deps.setIconTheme(value);
                return {key, value: deps.settings().iconTheme};
            }
            deps.setSetting(key, value);
            deps.applySettings();
            return {key, value: deps.settings()[key]};
        },
        // —— 设置树：只读清单 + 按行 id 写入（中/高风险走动作审批；按权限档路由的行看档位；布局形态永久不可写）——
        get_settings_tree: async (p, ctx) => {
            const paneId = String(p.pane || '').trim();
            // 惰性行先就绪：设置页没打开过时，开机自启行的「是否可写」才是真实状态。
            if (paneId) await deps.lazySettingRows.load();
            const tree = deps.buildSettingsTree();
            if (!paneId) {
                return {
                    panes: tree.panes.map((pane: any) => ({
                        id: pane.id, label: pane.label, group: pane.group, rowCount: pane.rows.length,
                    })),
                    note: '传 pane 查看该页的分组与行（id / 当前值 / 危险度 / 是否可写）',
                };
            }
            const pane = tree.panes.find((item: any) => item.id === paneId);
            if (!pane) throw new Error('未知设置页「' + paneId + '」；可用：' + tree.panes.map((item: any) => item.id).join(' / '));
            const groups = [];
            for (const row of pane.rows) {
                let group: any = groups[groups.length - 1];
                if (!group || group.name !== row.group) {
                    group = {name: row.group, rows: []};
                    groups.push(group);
                }
                group.rows.push(deps.settingsRowSnapshot(row));
            }
            return {pane: {id: pane.id, label: pane.label, group: pane.group}, groups};
        },
        set_setting_row: async (p, ctx) => {
            await deps.lazySettingRows.load();
            const row = deps.findSettingsRow(String(p.id || ''));
            if (!row) throw new Error('找不到设置行 id：' + p.id + '（先用 get_settings_tree 取 id）');
            if (row.protected) throw new Error('该设置行只能由用户手动修改：' + row.title);
            if (!row.settable) throw new Error('该设置行不可由 AI 写入：' + row.title + '（' + row.kind + '）');
            const coerced = deps.coerceSettingsValue(row.kind, row.control, p.value);
            if (!coerced.ok) throw new Error(coerced.error);
            const oldValue = deps.describeSettingsValue(row.kind, row.control);
            const newValue = deps.describeSettingsInput(row.kind, row.control, coerced.value);
            // 按权限档路由的行（开机自启）：full 直通 / edit·auto 审批 / read 拒绝，由权限策略表决定；
            // 其余行沿用「低风险直接生效，中/高风险弹审批卡」。
            const route = deps.settingRowRoute(row.id, ctx ? ctx.scope : null);
            if (route === 'deny') throw new Error('只读权限档不能修改「' + row.title + '」，请先把本会话切到每次询问或更高档');
            if (route ? route === 'approve' : row.risk !== 'low') {
                if (!ctx || typeof ctx.requestActionApproval !== 'function') {
                    throw new Error('该设置属于中/高风险，需要用户在界面审批；当前调用没有审批通道，拒绝执行');
                }
                const answer = await ctx.requestActionApproval(buildActionApprovalSpec('set_setting', {
                    title: row.title,
                    path: (row.paneLabel || row.pane) + (row.group ? ' / ' + row.group : '') + ' / ' + row.title + '（' + row.id + '）',
                    oldValue,
                    newValue,
                    // 与原 normalizeActionApprovalSpec 的默认值一致：行没登记 risk 时按 medium
                    risk: row.risk || 'medium',
                    riskReason: row.riskReason,
                    paneLabel: row.paneLabel || row.pane,
                    locate: {pane: row.pane, row: row.id},
                }));
                if (!answer || !answer.approved) return {applied: false, denied: true, note: '用户拒绝了本次设置修改'};
            }
            deps.applySettingsValue(row.kind, row.control, coerced.value);
            // 惰性行的保存是异步的（开机自启要写系统启动项）：等它落定再回读，被系统拒绝后的回退
            // 才不会被报成成功。
            await deps.lazySettingRows.settled();
            // 写后回读：部分行的 change 处理器会二次确认并把控件回退（例如把「新会话默认权限档」
            // 改成 full 时先弹确认框、把控件拨回原档），外层若直接报成功就是假成功。
            // 判据刻意只取「期望值与旧值不同、回读却仍是旧值」——窗口 / 数值字段会被 change
            // 里的格式化改写成 '8K' 这类形态，拿 newValue 做全等比较会误报。
            const applied = deps.describeSettingsValue(row.kind, row.control);
            if (applied === oldValue && newValue !== oldValue) {
                return {
                    applied: false, id: row.id, pane: row.pane, title: row.title, oldValue, newValue,
                    risk: row.risk,
                    note: '写入未生效：该行可能需要用户在确认框里再确认一次（控件已回退）、写入被系统拒绝（界面有失败提示），或该行暂无可写实现',
                };
            }
            return {
                applied: true, id: row.id, pane: row.pane, title: row.title, oldValue, newValue, risk: row.risk,
                ...(route ? {approval: route} : {}),
            };
        },
        cognition_toggle: async (p, ctx) => {
            // 认知索引启停（可选启用功能，默认关）：**无条件动作审批卡**——对齐生命周期钩子
            // / worktree 的口径，不管什么权限档都弹，用户拍板后才写。设置树里该行登记为
            // protected（deps.settings()-tree.js）：AI 的唯一写路径就是这张审批卡；手动开关走设置页。
            const control = document.getElementById('ai-opt-cognition') as HTMLInputElement | null;
            if (!control) throw new Error('当前版本没有认知索引设置项');
            const enabled = p.enabled === undefined ? !control.checked : p.enabled === true;
            const oldValue = control.checked ? '开启' : '关闭';
            const newValue = enabled ? '开启' : '关闭';
            if (typeof ctx.requestActionApproval !== 'function') {
                throw new Error('cognition_toggle 需要用户在界面审批；当前调用没有审批通道，拒绝执行');
            }
            const answer = await ctx.requestActionApproval(buildActionApprovalSpec('cognition_toggle', {
                enabled, oldValue, newValue,
            }));
            if (!answer || !answer.approved) return {applied: false, denied: true, note: '用户拒绝了本次认知索引' + (enabled ? '启用' : '关闭')};
            deps.applySettingsValue('switch', control, enabled);
            return {applied: true, enabled, oldValue, newValue};
        },
        request_bridge_mailbox: () => {
            // 跨 harness 消息开关：与桌面控制同型——AI 面板在 app_control 分发前拦截（要审批卡 +
            // 写 external-tools.json + 刷新镜像）；走到这里说明调用来自无面板宿主，确定性拒绝。
            throw new Error('request_bridge_mailbox 只能由 AI 面板在当前会话内发起');
        },
        request_desktop_control: (p, ctx) => {
            // 会话级桌面控制授权：必须由 AI 面板在会话上下文里执行（要 session + 桌面控制状态 +
            // pendingApprovals 审批通道）。ai-panel 的 app_control 分支已在分发前拦截并处理，
            // 走到这里说明调用来自没有面板的宿主（悬浮窗 / 调试台），确定性拒绝。
            throw new Error('request_desktop_control 只能由 AI 面板在当前会话内发起');
        },
    };
}
