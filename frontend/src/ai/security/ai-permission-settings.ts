// AI 设置 → 权限：审批授权路径、会话/项目级规则、端侧分类器（模型位/状态/自测/个性化）与审批记录。
// 从 ai-settings-dialog.ts 拆出（同域兄弟模块）；ctx 与原模块同源，宿主函数经 extras 注入。
import {
    commandFamilySignature, commandText, matchCommandRule,
} from './ai-command-rules.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';
import {
    accountModelsOf, modelRefLabel, resolveModelRef,
} from '../core/ai-config-model.ts';
import {fillModelSelect} from '../core/ai-model-options.ts';
import {
    PERMISSION_VERSION, emptyPermissionRules, formatRuleLines,
    normalizeLocalClassifierStrictness, normalizePermissionRules, webRuleSubject,
    writeRuleSubject,
} from './ai-permissions.ts';
import {describeSandboxGrant, sandboxHasResidue} from './ai-sandbox-grant.ts';
// 读根列表的比较口径（斜杠归一 + 去尾分隔 + 大小写不敏感）与判定侧同一实现，
// 否则清单里删掉的那条与实际放行的那条可能不是同一个字符串。
import {normalizeReadRoot} from './ai-read-roots.ts';
import {createSwitch} from '../../core/ui/public.ts';
import {parseJson} from '../../core/json/json-safe.ts';
// 插件 AI 工具注册表（纯逻辑，无 DOM）：权限面板据此渲染三层授权开关 + 批量授权
import * as pluginToolsMod from '../../plugin/registries/plugin-tools.ts';
// 纯函数改 import（依赖倒置 R1）。
import {aiJoinPath, aiPathDir} from '../core/ai-path.ts';
import {workspaceDataRoot, workspaceDataRootSync} from '../../core/workspace/workspace-profile-path.ts';
import {registerSettingsCloseCheck, noteSettingsWrite} from '../../core/settings/close-settlement.ts';
import {createOrderedWriteQueue} from './ai-write-queue.ts';

// 规则表的键类型：PermissionRules 未导出，从归一化函数反推其形状。
type RuleKind = 'command' | 'write' | 'delete' | 'web' | 'read';
type RuleBehavior = 'allow' | 'ask' | 'deny';

type RulesTable = ReturnType<typeof normalizePermissionRules>;

// 「总是允许」的授权清单横跨四个作用域：全局写路径（config.approvedPaths）、全局读根
// （config.approvedReadRoots，审批卡点「总是允许此目录」记住的，凭它放行工作区外读取）、
// 会话级压缩授权（session.compactAllowAlways）、会话级后台浏览器授权
// （session.browserBackgroundGrant，覆盖 AI 自己标签页的全部操作含页面脚本）。
// 清单渲染、清除按钮和按钮可用态都读这一组函数——读根此前只写不撤：用户点过「总是」之后，
// 设置页既看不到它、也没有删除路径，只能手改 ai-config.json。以后再加一类授权也走这里。
type ApprovedGrants = {
    writePaths: any[];
    readRoots: any[];
    compactSessions: any[];
    browserSessions: any[];
};

export function approvedGrantsOf(config: any, sessions: any[] | null | undefined): ApprovedGrants {
    const cfg = config || {};
    return {
        writePaths: Array.isArray(cfg.approvedPaths) ? cfg.approvedPaths : [],
        readRoots: Array.isArray(cfg.approvedReadRoots) ? cfg.approvedReadRoots : [],
        compactSessions: (Array.isArray(sessions) ? sessions : []).filter((session: any) => session && session.compactAllowAlways === true),
        browserSessions: (Array.isArray(sessions) ? sessions : []).filter((session: any) => session && session.browserBackgroundGrant === true),
    };
}

export function hasApprovedGrants(config: any, sessions: any[] | null | undefined): boolean {
    const grants = approvedGrantsOf(config, sessions);
    return !!(grants.writePaths.length || grants.readRoots.length || grants.compactSessions.length || grants.browserSessions.length);
}

// 三处一次清空并回报各清掉多少：调用方据此决定要不要 persistSessions、提示怎么写。
export function clearApprovedGrants(config: any, sessions: any[] | null | undefined) {
    const grants = approvedGrantsOf(config, sessions);
    if (config) {
        config.approvedPaths = [];
        config.approvedReadRoots = [];
    }
    for (const session of grants.compactSessions) session.compactAllowAlways = false;
    for (const session of grants.browserSessions) session.browserBackgroundGrant = false;
    return {
        writePaths: grants.writePaths.length,
        readRoots: grants.readRoots.length,
        compact: grants.compactSessions.length,
        browser: grants.browserSessions.length,
    };
}

// 沙箱授权残留的可读描述来自 ai-sandbox-grant.js（纯模块：本文件顶层挂了 window 监听，
// 测试不能直接 import 这里的纯函数）。

/**
 * createAIPermissionSettings 的依赖（由模块内实际用法反推，值类型暂标 any）。
 *
 * 依赖倒置第 1 步：先让 deps-shape 守卫能看见这个工厂，再做契约收口。
 */
export type PermissionSettingsSessionReader<Session> = {
    (): Session | null;
    /** Null means no session owner; an empty owned view means no active session. */
    (view: 'command-grants'): Readonly<{session: Session | null}> | null;
};

export type AIPermissionSettingsDeps = {
    /** 宿主界面重绘出口（D 类：散回调收成 1 个契约，见 core/ai-ui-port.ts）。 */
    ui: AIUiPort;
    aiNormalizePath: (...args: any[]) => any;
    aiPathKey: (...args: any[]) => any;
    aiProjectRoot: (...args: any[]) => any;
    aiWorkspaceKey: (...args: any[]) => any;
    backend: any;
    currentSession: PermissionSettingsSessionReader<{id: string; workspace?: string}>;
    flash: (...args: any[]) => any;
    getConfig: (...args: any[]) => any;
    getPermissionAudit: (...args: any[]) => any;
    getPluginCommandClassifiers: (...args: any[]) => any;
    getPluginLoadErrors: (...args: any[]) => any;
    getScopeRoot: (...args: any[]) => any;
    getSessions: (...args: any[]) => any;
    localClassifier: (...args: any[]) => any;
    openSettings: (...args: any[]) => any;
    opt: any;
    readTextFile: (...args: any[]) => any;
    saveAIConfig: (...args: any[]) => any;
    /** 会话授权（后台浏览器等）撤销后落盘；缺省 = 只改内存。 */
    persistSessions?: (...args: any[]) => any;
};

export function createAIPermissionSettings(ctx: AIPermissionSettingsDeps, extras: any) {

    const opt = ctx.opt;
    const flash = ctx.flash;
    const backend = ctx.backend;
    const readTextFile = ctx.readTextFile;
    const currentSession = ctx.currentSession;
    const saveAIConfig = ctx.saveAIConfig;
    const aiNormalizePath = ctx.aiNormalizePath;
    const aiPathKey = ctx.aiPathKey;
    const aiProjectRoot = ctx.aiProjectRoot;
    const aiWorkspaceKey = ctx.aiWorkspaceKey;
    const getConfig = ctx.getConfig;
    const getSessions = typeof ctx.getSessions === 'function' ? ctx.getSessions : () => [];
    const localClassifier = ctx.localClassifier;
    const openSettings = ctx.openSettings;
    const getPluginCommandClassifiers = ctx.getPluginCommandClassifiers;
    const getPluginLoadErrors = typeof ctx.getPluginLoadErrors === 'function' ? ctx.getPluginLoadErrors : null;
    const getPermissionAudit = ctx.getPermissionAudit;
    const persistSessions = typeof ctx.persistSessions === 'function' ? ctx.persistSessions : () => {};

// 插件注册表可能在异步加载中变化（启动加载 / 市场装完 / 刷新）：loadPlugins 完成时广播
// cadt-plugins-loaded，端侧模型位与状态行原位刷新——避免「装了插件下拉里没有、要手动刷新」
window.addEventListener('cadt-plugins-loaded', renderLocalClassifierSettings);
let semanticAutoRecheckDone = false; // 注册表空时的自动补扫，每会话一次（见 renderLocalClassifierSettings）

    // 测试框输入防抖：原内联在 bindSettingsPane 的监听里，随 runLocalClassifierTest 迁入本域
    let previewSequence = 0;
    function scheduleLocalClassifierTest() {
        previewSequence += 1;
        if (localClassifierTestTimer) clearTimeout(localClassifierTestTimer);
        localClassifierTestTimer = setTimeout(runLocalClassifierTest, 250);
    }

    // 授权清单：写路径与工作区外读根分两组画，各自带 × 撤销。只有一组非空时只出那一组
    // （空组不占一行）；两组都空才给一条合并空态。删除比较口径：写路径走 aiPathKey，
    // 读根走 normalizeReadRoot（与放行判定同一实现）。
    function renderApprovedSettings() {
        if (!opt.approved) return;
        opt.approved.innerHTML = '';
        const grants = approvedGrantsOf(getConfig(), getSessions());
        const groups = [
            {
                title: '写路径',
                rows: grants.writePaths,
                removedLabel: '已移除授权：',
                removeOne: (path: any) => {
                    getConfig().approvedPaths = (getConfig().approvedPaths || [])
                        .filter((item: any) => aiPathKey(item) !== aiPathKey(path));
                },
            },
            {
                title: '工作区外读根',
                rows: grants.readRoots,
                removedLabel: '已移除读根授权：',
                removeOne: (path: any) => {
                    getConfig().approvedReadRoots = (getConfig().approvedReadRoots || [])
                        .filter((item: any) => normalizeReadRoot(item) !== normalizeReadRoot(path));
                },
            },
        ];
        if (!grants.writePaths.length && !grants.readRoots.length && !grants.browserSessions.length) {
            appendApprovedNote('（无，所有写操作与工作区外读取每次询问）');
        }
        for (const group of groups) {
            if (!group.rows.length) continue;
            appendApprovedNote(group.title, 'ai-approved-group');
            for (const path of group.rows) {
                const row = document.createElement('div');
                row.className = 'ai-approved-row';
                const text = document.createElement('span');
                text.className = 'ai-approved-path';
                text.textContent = String(path);
                const remove = document.createElement('button');
                remove.type = 'button';
                remove.className = 'ai-approved-remove';
                remove.textContent = '×';
                remove.addEventListener('click', () => {
                    group.removeOne(path);
                    saveAIConfig();
                    renderApprovedSettings();
                    flash(group.removedLabel + path);
                });
                row.append(text, remove);
                opt.approved.appendChild(row);
            }
        }
        // 会话级后台浏览器授权：只对 AI 自己创建的标签页生效；这里逐条撤销（接管标签从来不受它影响）
        if (grants.browserSessions.length) {
            appendApprovedNote('AI 浏览器后台授权', 'ai-approved-group');
            for (const session of grants.browserSessions) {
                const label = String(session.title || session.id || '未命名会话');
                const row = document.createElement('div');
                row.className = 'ai-approved-row';
                const text = document.createElement('span');
                text.className = 'ai-approved-path';
                text.textContent = label + ' · 全部浏览器操作（含页面脚本）';
                const remove = document.createElement('button');
                remove.type = 'button';
                remove.className = 'ai-approved-remove';
                remove.textContent = '×';
                remove.dataset.tip = '撤销后该会话的浏览器操作恢复逐次询问';
                remove.addEventListener('click', () => {
                    session.browserBackgroundGrant = false;
                    persistSessions();
                    renderApprovedSettings();
                    flash('已撤销浏览器后台授权：' + label);
                });
                row.append(text, remove);
                opt.approved.appendChild(row);
            }
        }
        // 可用态与清除按钮共用同一判据：只有会话级压缩授权时按钮仍要可用，否则用户无处撤销。
        if (opt.approvedClear) opt.approvedClear.disabled = !hasApprovedGrants(getConfig(), getSessions());
    }

    function appendApprovedNote(text: string, className = 'ai-approved-empty') {
        const el = document.createElement('span');
        el.className = className;
        el.textContent = text;
        opt.approved.appendChild(el);
    }

    // 插件 AI 工具授权：三层开关（全局总闸 / 插件级 / 工具级）。
    // readOnly 工具多一个「只读档可用」子开关——插件声明只是候选资格，放行必须由用户勾。
    // 安全模型见 docs/unfinished-plans/plugin-tool-security.md（M2 定稿）。
    function ensurePluginToolAuth() {
        const cfg = getConfig();
        if (!cfg.pluginTools || typeof cfg.pluginTools !== 'object') {
            cfg.pluginTools = {enabled: false, plugins: {}};
        }
        const auth = cfg.pluginTools;
        if (!auth.plugins || typeof auth.plugins !== 'object') auth.plugins = {};
        return auth;
    }

    function renderPluginToolSettings() {
        const listEl = document.getElementById('ai-plugin-tools-list');
        const emptyEl = document.getElementById('ai-plugin-tools-empty');
        const masterEl = document.getElementById('ai-opt-plugin-tools');
        const allOnEl = document.getElementById('ai-plugin-tools-all-on');
        const allOffEl = document.getElementById('ai-plugin-tools-all-off');
        const summaryEl = document.getElementById('ai-plugin-tools-summary');
        const mod = pluginToolsMod;
        if (!listEl || !masterEl || !mod || typeof mod.pluginToolsByPlugin !== 'function') return;

        const auth = ensurePluginToolAuth();
        if (!masterEl.dataset.boundPluginTools) {
            masterEl.addEventListener('change', () => {
                ensurePluginToolAuth().enabled = (masterEl as HTMLInputElement).checked === true;
                saveAIConfig();
                renderPluginToolSettings();
            });
            masterEl.dataset.boundPluginTools = '1';
        }
        (masterEl as HTMLInputElement).checked = auth.enabled === true;

        const groups = mod.pluginToolsByPlugin() || [];
        // 批量授权：全选启用 / 全部取消作用于所有插件；只开工具级 on，不动只读档子开关。
        // 每次 render 重绑（节点不重建，按钮身份稳定），闭包里读最新 groups。
        const bulkApply = (enabled: any, onlyPluginId: any) => {
            if (typeof mod.setPluginToolsAuth !== 'function') return;
            // 走 ensurePluginToolAuth 拿到的就是 getConfig() 的同一个可变对象，
            // 写回它的 pluginTools 字段后 saveAIConfig 才会落盘（与逐个开关同路径）。
            const store = ensurePluginToolAuth();
            const next = mod.setPluginToolsAuth(store, groups, enabled, onlyPluginId);
            store.enabled = next.enabled;
            store.plugins = next.plugins;
            saveAIConfig();
            renderPluginToolSettings();
        };
        if (allOnEl && !allOnEl.dataset.boundBulk) {
            allOnEl.addEventListener('click', () => bulkApply(true, null));
            allOnEl.dataset.boundBulk = '1';
        }
        if (allOffEl && !allOffEl.dataset.boundBulk) {
            allOffEl.addEventListener('click', () => bulkApply(false, null));
            allOffEl.dataset.boundBulk = '1';
        }
        const hasTools = groups.some((g: any) => (g.tools || []).length);
        if (allOnEl) (allOnEl as HTMLInputElement).disabled = !hasTools;
        if (allOffEl) (allOffEl as HTMLInputElement).disabled = !hasTools;
        if (summaryEl) {
            const count = typeof mod.countAuthorizedPluginTools === 'function'
                ? mod.countAuthorizedPluginTools(auth, groups) : null;
            summaryEl.textContent = count && count.total
                ? '已启用 ' + count.enabled + ' / ' + count.total + ' 个工具'
                : '';
        }

        listEl.textContent = '';
        if (emptyEl) emptyEl.style.display = groups.length ? 'none' : '';

        for (const group of groups) {
            const pid = group.pluginId;
            const ensurePlugin = () => {
                const store = ensurePluginToolAuth();
                if (!store.plugins[pid] || typeof store.plugins[pid] !== 'object') {
                    store.plugins[pid] = {allow: false, tools: {}};
                }
                const entry = store.plugins[pid];
                if (!entry.tools || typeof entry.tools !== 'object') entry.tools = {};
                return entry;
            };
            const pluginState = ensurePlugin();
            const allowed = pluginState.allow === true;

            // 插件卡片：头（名称 + 工具数/已启用数 + 单插件批量 + 允许开关）+ 工具行；未允许时整卡降透明度
            const card = document.createElement('div');
            card.className = 'ai-pt-group' + (allowed ? '' : ' ai-pt-group-off');

            const enabledCount = (group.tools || []).filter((t: any) => {
                const st = mod.toolAuthState ? mod.toolAuthState(ensurePluginToolAuth(), pid, t.name) : null;
                return allowed && st && st.toolOn;
            }).length;

            const head = document.createElement('div');
            head.className = 'ai-pt-head';
            const nameEl = document.createElement('span');
            nameEl.className = 'ai-pt-name';
            nameEl.textContent = group.pluginName;
            const subEl = document.createElement('span');
            subEl.className = 'ai-pt-sub';
            subEl.textContent = group.tools.length + ' 个工具 · 已启用 ' + enabledCount + '/' + group.tools.length;
            const nameWrap = document.createElement('div');
            nameWrap.className = 'ai-pt-name-wrap';
            nameWrap.append(nameEl, subEl);

            const allowSwitch = createSwitch({
                checked: allowed,
                onChange() {
                    ensurePlugin().allow = (this as HTMLInputElement).checked === true;
                    saveAIConfig();
                    renderPluginToolSettings();
                },
            });
            // 单插件批量：一键把该插件下所有工具开/关（只动工具 on，不碰插件 allow 总闸；
            // 同样不动只读档子开关）。插件未允许时禁用——总闸关着，批量开工具无意义。
            const bulkBtn = document.createElement('button');
            bulkBtn.type = 'button';
            bulkBtn.className = 'ai-perm-mini ai-plugin-tools-bulk-one';
            const allThisOn = (group.tools || []).length > 0 && enabledCount === group.tools.length;
            bulkBtn.textContent = allThisOn ? '取消此插件' : '全选此插件';
            bulkBtn.dataset.tip = !allowed
                ? '先允许该插件，再批量开关其工具'
                : (allThisOn
                    ? '关闭该插件下所有工具的授权'
                    : '一次开启该插件下所有工具的授权（只读档仍须逐个勾选）');
            bulkBtn.disabled = !allowed;
            bulkBtn.addEventListener('click', () => {
                if (typeof mod.setPluginToolsBulkOn !== 'function') return;
                const store = ensurePluginToolAuth();
                const next = mod.setPluginToolsBulkOn(store, groups, pid, !allThisOn);
                store.plugins = next.plugins;
                saveAIConfig();
                renderPluginToolSettings();
            });

            const headRight = document.createElement('div');
            headRight.className = 'ai-pt-head-right';
            headRight.append(bulkBtn, allowSwitch.element);
            head.append(nameWrap, headRight);
            card.appendChild(head);

            const body = document.createElement('div');
            body.className = 'ai-pt-body';
            for (const tool of group.tools) {
                const ensureTool = () => {
                    const plugin = ensurePlugin();
                    if (!plugin.tools[tool.name] || typeof plugin.tools[tool.name] !== 'object') {
                        plugin.tools[tool.name] = {on: false, readOnlyOk: false};
                    }
                    return plugin.tools[tool.name];
                };
                const entry = ensureTool();

                const row = document.createElement('div');
                row.className = 'ai-pt-tool';
                const main = document.createElement('div');
                main.className = 'ai-pt-tool-main';
                const title = document.createElement('div');
                title.className = 'ai-pt-tool-name';
                title.textContent = tool.name;
                const badge = document.createElement('span');
                badge.className = 'ai-pt-badge' + (tool.readOnly ? '' : ' ai-pt-badge-write');
                badge.textContent = tool.readOnly ? '只读' : '写入';
                title.appendChild(badge);
                const desc = document.createElement('div');
                desc.className = 'ai-pt-tool-desc';
                desc.textContent = tool.description.length > 80
                    ? tool.description.slice(0, 80) + '…'
                    : tool.description;
                main.append(title, desc);

                const right = document.createElement('div');
                right.className = 'ai-pt-tool-right';
                const status = document.createElement('span');
                status.className = 'ai-pt-status' + (allowed && entry.on === true ? ' ai-pt-status-on' : '');
                status.textContent = !allowed ? '先允许该插件' : (entry.on === true ? '已授权' : '未授权');
                const toolSwitch = createSwitch({
                    checked: entry.on === true,
                    disabled: !allowed,
                    title: allowed ? '' : '先允许该插件',
                    onChange() {
                        ensureTool().on = (this as HTMLInputElement).checked === true;
                        saveAIConfig();
                        renderPluginToolSettings();
                    },
                });
                right.append(status, toolSwitch.element);
                row.append(main, right);
                body.appendChild(row);

                // 只读档子开关：降级成带文字标签的二级行，不再和工具开关并排裸放
                if (tool.readOnly) {
                    const sub = document.createElement('div');
                    sub.className = 'ai-pt-subrow';
                    const subLabel = document.createElement('span');
                    subLabel.className = 'ai-pt-sublabel';
                    subLabel.textContent = '允许在只读档使用';
                    const subHint = document.createElement('span');
                    subHint.className = 'ai-pt-subhint';
                    subHint.textContent = '默认关闭';
                    const roSwitch = createSwitch({
                        checked: entry.readOnlyOk === true,
                        disabled: !allowed || entry.on !== true,
                        title: '允许在只读档使用（默认关闭）',
                        onChange() {
                            ensureTool().readOnlyOk = (this as HTMLInputElement).checked === true;
                            saveAIConfig();
                            renderPluginToolSettings();
                        },
                    });
                    sub.append(subLabel, subHint, roSwitch.element);
                    body.appendChild(sub);
                }
            }
            card.appendChild(body);
            listEl.appendChild(card);
        }
    }

    const PERMISSION_KIND_LABELS = {command: 'Bash', write: 'Write', delete: 'Delete', web: 'Web', read: 'Read', worktree: '隔离工作区'};
    const AUDIT_SOURCE_LABELS = {
        readonly: '只读命令',
        family: '已知命令族',
        classifier: 'AI 分类器',
        'local-classifier': '端侧分类器',
        session: '本会话授权',
        project: '项目规则',
        full: '完全权限',
        dangerous: '危险命令',
        risky: '风险路径',
        scope: '逐次询问',
        default: '默认放行',
        auto: '自动权限档',
        user: '用户批准',
        confirm: '确认弹窗',
        'worktree-isolation': '隔离区主根只读',
        'agent-worktree': '子代理隔离前缀',
    };

    function sessionRulePattern(rule: any) {
        if (!rule) return '';
        return rule.mode === 'family'
            ? String(rule.signature || '') + ':*'
            : commandText(rule.command);
    }

    function auditRulePattern(entry: any) {
        if (!entry) return '';
        if (entry.kind === 'command') {
            const family = commandFamilySignature(entry.subject);
            return family ? family.signature + ':*' : commandText(entry.subject);
        }
        if (entry.kind === 'write' || entry.kind === 'delete' || entry.kind === 'read') return writeRuleSubject(entry.subject);
        if (entry.kind === 'web') {
            return entry.subject.startsWith('domain:')
                ? entry.subject
                : (webRuleSubject(entry.subject) || entry.subject);
        }
        return '';
    }

    function removeCommandApprovalRule(session: any, rule: any) {
        if (!session || !session.id) return false;
        const list = commandRulesFor(session);
        const index = list.indexOf(rule);
        if (index < 0) return false;
        list.splice(index, 1);
        if (!list.length) commandApprovalRules.delete(session.id);
        return true;
    }

    async function removeProjectRule(kind: RuleKind, behavior: RuleBehavior, rule: string) {
        return enqueueProjectRulesMutation(async () => {
            const current = await ensureProjectRules(true);
            const next: RulesTable = normalizePermissionRules(current);
            const list = next[kind] && next[kind][behavior];
            if (!list) return false;
            const index = list.findIndex((item) => item.toLowerCase() === String(rule || '').toLowerCase());
            if (index < 0) return false;
            list.splice(index, 1);
            await saveProjectRules(next);
            renderPermissionSettings();
            refreshPermissionEditors().catch(() => {});
            return true;
        });
    }

    function projectRuleRow(kind: any, behavior: any, rule: any) {
        const row = document.createElement('div');
        row.className = 'ai-perm-row';
        const kindLabel = document.createElement('span');
        kindLabel.className = 'ai-perm-kind';
        kindLabel.textContent = (PERMISSION_KIND_LABELS as Record<string, string>)[kind] || kind;
        const pattern = document.createElement('span');
        pattern.className = 'ai-perm-pattern';
        pattern.textContent = rule;
        const badge = document.createElement('span');
        badge.className = 'ai-perm-decision ' + behavior;
        badge.textContent = behavior;
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'ai-perm-mini';
        remove.textContent = '×';
        remove.addEventListener('click', () => {
            removeProjectRule(kind, behavior, rule).then((removed: any) => {
                if (removed) flash('已删除项目规则：' + rule);
            }).catch((e: any) => flash('删除失败：' + (((e as Error)?.message) || e), true));
        });
        row.append(kindLabel, pattern, badge, remove);
        return row;
    }

    function renderProjectRuleTable() {
        if (!opt.permissionTable) return;
        const rules = currentProjectRules();
        opt.permissionTable.innerHTML = '';
        let total = 0;
        for (const behavior of ['deny', 'ask', 'allow'] as RuleBehavior[]) {
            for (const kind of ['command', 'write', 'delete', 'web', 'read'] as RuleKind[]) {
                for (const rule of rules[kind][behavior]) {
                    total += 1;
                    opt.permissionTable.appendChild(projectRuleRow(kind, behavior, rule));
                }
            }
        }
        if (!total) {
            const empty = document.createElement('span');
            empty.className = 'ai-approved-empty';
            empty.textContent = '（没有项目规则）';
            opt.permissionTable.appendChild(empty);
        }
    }

    // 分类器模型下拉：跟随当前模型（默认）+ 所有账号下的模型条目。
    // logPermission 每条审批记录都会触发本页重渲，用签名比对避免重建下拉打断交互。
    function renderClassifierModelOptions() {
        if (!opt.permissionClassifierModel) return;
        const select = opt.permissionClassifierModel;
        const groups = getConfig().profileGroups;
        const signature = getConfig().profiles.map((account: any) =>
            account.id + ':' + accountModelsOf(account, groups).map((entry: any) =>
                entry.id + ':' + (modelRefLabel(account, entry) || '')).join(',')).join('|');
        if (select.dataset.optionsSig !== signature) {
            select.dataset.optionsSig = signature;
            fillModelSelect(select, '跟随当前模型（默认）', getConfig().profiles, groups);
        }
        const wanted = resolveModelRef(getConfig().autoClassifierModel, getConfig().profiles, getConfig().profileGroups);
        if (select.value !== wanted) select.value = wanted;
    }

    // 端侧分类器设置区（docs/finished-plans/local-command-classifier.md §5/§7）：
    // 开关、严格度、个性化、测试框（不产生审批记录）、重置 / 清空 / 导出。
    let localClassifierTestTimer: ReturnType<typeof setTimeout> | 0 = 0;
    const LOCAL_CLASSIFIER_STRICTNESS_NAMES = {loose: '宽松', standard: '标准', strict: '严格'};

    function renderLocalClassifierSettings() {
        if (!opt.localClassifierStatus) return;
        if (opt.localLinear) opt.localLinear.value = getConfig().localClassifierLinear === 'off' ? 'off' : 'builtin';
        renderSemanticModelOptions();
        if (opt.localClassifierStrictness) opt.localClassifierStrictness.value = normalizeLocalClassifierStrictness(getConfig().localClassifierStrictness);
        if (opt.localClassifierPersonalize) opt.localClassifierPersonalize.checked = getConfig().localClassifierPersonalize === true;
        renderLocalClassifierStatus();
        // 时序兜底（实测事故：启动加载早已完成但注册表是空的，手动点刷新才出来）：
        // 渲染时注册表空且无加载错误 → 自动补一次重扫；每次会话只补一次防循环，
        // 完成后经 cadt-plugins-loaded 事件回填下拉与状态行
        const pluginsNow = typeof getPluginCommandClassifiers === 'function' ? getPluginCommandClassifiers() : [];
        const loadErrorsNow = getPluginLoadErrors ? getPluginLoadErrors() : [];
        if (!pluginsNow.length && !loadErrorsNow.length && !semanticAutoRecheckDone && ctx.ui.refreshPlugins) {
            semanticAutoRecheckDone = true;
            Promise.resolve(ctx.ui.refreshPlugins()).catch(() => {}); // loadPlugins 自己收集错误，完成后事件回填
        }
    }

    // 语义模型下拉：全部已装（默认）/ 各已注册分类器 / 关闭；当前值被卸载时补一条「未找到」保显示
    function renderSemanticModelOptions() {
        if (!opt.localSemantic) return;
        const plugins = typeof getPluginCommandClassifiers === 'function' ? getPluginCommandClassifiers() : [];
        const wanted = getConfig().localClassifierSemantic || '';
        opt.localSemantic.innerHTML = '';
        const add = (value: any, text: any) => {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = text;
            opt.localSemantic.appendChild(option);
        };
        add('', '全部已装（默认）');
        for (const item of plugins) add(item.id, item.label || item.id);
        add('off', '关闭');
        if (wanted && wanted !== 'off' && !plugins.some((item: any) => item.id === wanted)) add(wanted, wanted + '（未找到）');
        opt.localSemantic.value = wanted;
    }

    let statusSequence = 0;
    function renderLocalClassifierStatus() {
        const seq = ++statusSequence;
        if (!opt.localClassifierStatus) return;
        const plugins = typeof getPluginCommandClassifiers === 'function' ? getPluginCommandClassifiers() : [];
        const semanticSetting = getConfig().localClassifierSemantic || '';
        // 语义模型位按当前选择过滤：关闭 / 指定一个 / 全部
        const visibleSemantic = semanticSetting === 'off'
            ? []
            : (semanticSetting ? plugins.filter((item: any) => item.id === semanticSetting) : plugins);
        // 插件已安装但加载失败时如实显示原因，不误报「未安装」
        const loadErrors = getPluginLoadErrors ? getPluginLoadErrors() : [];
        // 语义模型跳转口：语义模型位无可用模型时显示，一键带 onnx 关键词跳插件市场搜索
        if (opt.localClassifierMarket) {
            opt.localClassifierMarket.classList.toggle('hidden', visibleSemantic.length > 0);
            opt.localClassifierMarket.onclick = () => openSettings('plugins', 'onnx');
        }
        const mod = typeof localClassifier === 'function' ? localClassifier() : null;
        const readiness = mod?.getSemanticReadiness?.();
        const expected = semanticSetting ? [semanticSetting] : readiness?.expectedIds || [];
        const missing = expected.some((id: string) => !visibleSemantic.some((item: any) => item.id === id));
        let pluginPart;
        if (semanticSetting === 'off') pluginPart = '语义模型已关闭';
        else if (readiness?.pending) pluginPart = loadErrors.length ? '语义模型状态未知，插件扫描失败' : '语义模型状态待确认';
        else if (missing) pluginPart = '所选语义模型未就绪';
        else if (visibleSemantic.length) pluginPart = '插件：' + visibleSemantic.map((p: any) => p.label || p.id).join('、');
        else pluginPart = loadErrors.length ? '插件加载失败：' + loadErrors[0] : '语义模型未安装';
        if (getConfig().localClassifierEnabled !== true) {
            opt.localClassifierStatus.textContent = pluginPart || '未启用';
            return;
        }
        if (!mod) {
            opt.localClassifierStatus.textContent = pluginPart || '不可用';
            return;
        }
        // 渲染只读快照；不能因打开设置页而初始化正式模型或排队学习。
        if (getConfig().localClassifierLinear === 'off') {
            opt.localClassifierStatus.textContent = '线性已关闭 · ' + pluginPart;
            return;
        }
        if (typeof mod.previewStatus !== 'function') {
            opt.localClassifierStatus.textContent = '只读状态不可用 · ' + pluginPart;
            return;
        }
        return mod.previewStatus().then((st: any) => {
            if (seq !== statusSequence) return;
            const bits = [getConfig().localClassifierLinear === 'off' ? '线性已关闭' : '出厂 ' + (st.factoryVersion || '—')];
            if (getConfig().localClassifierPersonalize === true) {
                bits.push('样本 ' + st.sampleCount);
                bits.push('delta ' + st.deltaDims + ' 维');
                if (st.trainedAt) bits.push('最近学习 ' + new Date(st.trainedAt).toLocaleString());
            }
            const disabled = (st as typeof st & {disabled?: string[]}).disabled || [];
            if (disabled.length) bits.push('已熔断：' + disabled.join('、'));
            if (pluginPart) bits.push(pluginPart);
            opt.localClassifierStatus.textContent = bits.join(' · ');
        }).catch(() => {
            if (seq === statusSequence) opt.localClassifierStatus.textContent = '权重状态读取失败 · ' + pluginPart;
        });
    }

    // 只展示本地证据，不调用正式审批/远程分类器，不更新个性化学习或熔断计数。
    async function runLocalClassifierTest() {
        const seq = ++previewSequence;
        const result = opt.localClassifierTestResult;
        if (!result) return;
        const command = String(opt.localClassifierTest?.value || '').trim();
        const cfg = getConfig();
        const snapshot = () => {
            const current = getConfig();
            return [current.localClassifierEnabled, current.localClassifierLinear, current.localClassifierSemantic,
                current.localClassifierStrictness, current.localClassifierPersonalize].join(':');
        };
        const selected = snapshot();
        if (!command) { result.textContent = ''; return; }
        const mod = typeof localClassifier === 'function' ? localClassifier() : null;
        if (typeof mod?.previewAll !== 'function') { result.textContent = '端侧预览不可用'; return; }
        const render = (text: string) => {
            if (seq !== previewSequence) return;
            result.textContent = selected === snapshot() &&
                command === String(opt.localClassifierTest?.value || '').trim() ? text : '';
        };
        result.textContent = '正在预览端侧分类…';
        try {
            const r = await mod.previewAll(command, {toolName: 'run_command'});
            if (!r) { render('未启用可用的端侧分类器（未评估）'); return; }
            const parts = (r.layers || []).map((layer: any) =>
                (layer.id === 'builtin-linear' ? '线性' : layer.label || layer.id) + ' ' +
                (Number.isFinite(layer.score) ? layer.score.toFixed(3) : '无有效分数'));
            const strictness = LOCAL_CLASSIFIER_STRICTNESS_NAMES[normalizeLocalClassifierStrictness(cfg.localClassifierStrictness)];
            if (r.manualRequired || !Number.isFinite(r.score)) {
                parts.push('必须人工复核：' + (r.reason || '缺少有效结果'));
            } else {
                parts.push('综合 ' + r.score.toFixed(3) + '（' + strictness + '阈值 ' + r.threshold + '）' +
                    (r.allow ? '，低于阈值' : '，建议复核'));
            }
            render('仅预览，不授权 · ' + parts.join(' · '));
        } catch {
            render('端侧预览不可用，未授权');
        }
    }
    // ---- 子代理命令沙箱：授权残留的检查与清理（docs/finished-plans/subagent-sandbox.md §4 阶段 D） ----
    // 授权是跨会话复用的缓存，日常不必清理；这里只为「想还原目录权限」的用户提供出口。
    let sandboxGrantBound = false;
    let sandboxGrantBusy = false;

    function sandboxWorkspaceRoot() {
        const root = typeof ctx.getScopeRoot === 'function' ? ctx.getScopeRoot() : '';
        return root || aiProjectRoot() || '';
    }

    async function refreshSandboxGrant() {
        if (!opt.sandboxState) return;
        if (!backend.SandboxScan) {
            opt.sandboxState.textContent = '当前版本不支持沙箱授权检查';
            if (opt.sandboxScanBtn) opt.sandboxScanBtn.disabled = true;
            if (opt.sandboxRevokeBtn) opt.sandboxRevokeBtn.disabled = true;
            return;
        }
        const root = sandboxWorkspaceRoot();
        if (!root) {
            opt.sandboxState.textContent = '（未打开工作区）';
            if (opt.sandboxRevokeBtn) opt.sandboxRevokeBtn.disabled = true;
            return;
        }
        opt.sandboxState.textContent = '检查中…';
        try {
            const state = await backend.SandboxScan(root);
            opt.sandboxState.textContent = describeSandboxGrant(state);
            if (opt.sandboxRevokeBtn) opt.sandboxRevokeBtn.disabled = !sandboxHasResidue(state);
        } catch (e) {
            opt.sandboxState.textContent = '检查失败：' + (((e as Error)?.message) || e);
            if (opt.sandboxRevokeBtn) opt.sandboxRevokeBtn.disabled = true;
        }
    }

    async function revokeSandboxGrant() {
        if (sandboxGrantBusy || !opt.sandboxState) return;
        const root = sandboxWorkspaceRoot();
        if (!root || !backend.SandboxRevoke) return;
        sandboxGrantBusy = true;
        if (opt.sandboxRevokeBtn) opt.sandboxRevokeBtn.disabled = true;
        opt.sandboxState.textContent = '正在清除…';
        try {
            const state = await backend.SandboxRevoke(root);
            opt.sandboxState.textContent = sandboxHasResidue(state)
                ? describeSandboxGrant(state)
                : '已清除本工作区的沙箱授权与完整性标签（子代理下次执行时会重新授权）';
        } catch (e) {
            opt.sandboxState.textContent = '清除失败：' + (((e as Error)?.message) || e);
        } finally {
            sandboxGrantBusy = false;
            if (opt.sandboxRevokeBtn) opt.sandboxRevokeBtn.disabled = true;
        }
    }

    function renderSandboxGrant() {
        if (!opt.sandboxState) return;
        if (!sandboxGrantBound) {
            sandboxGrantBound = true;
            if (opt.sandboxScanBtn) opt.sandboxScanBtn.addEventListener('click', () => { refreshSandboxGrant(); });
            if (opt.sandboxRevokeBtn) opt.sandboxRevokeBtn.addEventListener('click', () => { revokeSandboxGrant(); });
        }
        refreshSandboxGrant();
    }

    let displayedGrantSessionId: string | null = null;
    function isDisplayedGrantTarget(id: string): boolean {
        return !!id && displayedGrantSessionId === id && currentSession('command-grants')?.session?.id === id;
    }
    function bindSessionGrantClear(onCleared: () => void): void {
        opt.permissionsSessionClear?.addEventListener('click', () => {
            const id = displayedGrantSessionId;
            if (!id || !isDisplayedGrantTarget(id) || !commandApprovalRules.get(id)?.length) return;
            commandApprovalRules.delete(id);
            renderPermissionSettings();
            onCleared();
        });
    }

    function renderPermissionSettings() {
        if (opt.permissionsPath) {
            const path = projectRulesPath();
            const root = projectRulesRoot();
            opt.permissionsPath.textContent = path || (root ? '（正在确认工作区数据目录…）' : '（未打开工作区）');
            if (!path && root) {
                // 数据目录尚未确认：向宿主要一次，拿到后回填真实路径。
                void workspaceDataRoot(backend, root).then(resolved => {
                    if (resolved && opt.permissionsPath) {
                        opt.permissionsPath.textContent = aiJoinPath(resolved, 'permissions.json');
                    }
                }).catch(() => {
                    // 忽略原因：解析失败时保留占位文案，不得显示成项目内路径
                });
            }
        }
        if (opt.permissionClassifier) opt.permissionClassifier.checked = getConfig().autoClassifier === true;
        renderClassifierModelOptions();
        renderLocalClassifierSettings();
        renderSandboxGrant();
        if (opt.permissionsSession) {
            opt.permissionsSession.innerHTML = '';
            const grantView = currentSession('command-grants');
            const session = grantView?.session ?? null;
            displayedGrantSessionId = session?.id || null;
            const rules = session ? commandRulesFor(session) : [];
            if (!session || !rules.length) {
                const empty = document.createElement('span');
                empty.className = 'ai-approved-empty';
                empty.textContent = grantView
                    ? '（无；审批卡里的「本会话允许」会出现在这里）'
                    : '此设置窗口不持有会话，无法查看或清除会话命令授权。';
                opt.permissionsSession.appendChild(empty);
            } else {
                for (const rule of rules.slice().reverse()) {
                    const row = document.createElement('div');
                    row.className = 'ai-approved-row';
                    const text = document.createElement('span');
                    text.className = 'ai-approved-path';
                    text.textContent = (rule.mode === 'family' ? '同类命令 ' : '相同命令 ') + (rule.signature || rule.command);
                    const cwd = document.createElement('span');
                    cwd.className = 'ai-perm-cwd';
                    cwd.textContent = rule.cwd || '';
                    const project = document.createElement('button');
                    project.type = 'button';
                    project.className = 'ai-perm-mini';
                    project.textContent = '存入项目';
                    project.addEventListener('click', () => {
                        const pattern = sessionRulePattern(rule);
                        if (!pattern || !isDisplayedGrantTarget(session.id) || !commandRulesFor(session).includes(rule)) return;
                        addProjectRule('command', 'allow', pattern, session).then((added: any) => {
                            flash(added
                                ? '已加入项目规则：' + pattern + ' → allow'
                                : '项目规则已存在：' + pattern);
                        }).catch((e: any) => flash('保存失败：' + (((e as Error)?.message) || e), true));
                    });
                    const remove = document.createElement('button');
                    remove.type = 'button';
                    remove.className = 'ai-perm-mini';
                    remove.textContent = '×';
                    remove.addEventListener('click', () => {
                        if (!isDisplayedGrantTarget(session.id) || !removeCommandApprovalRule(session, rule)) return;
                        renderPermissionSettings();
                        flash('已删除本会话授权');
                    });
                    row.append(text, cwd, project, remove);
                    opt.permissionsSession.appendChild(row);
                }
            }
            if (opt.permissionsSessionClear) {
                opt.permissionsSessionClear.disabled = !rules.length;
                const group = opt.permissionsSessionClear.closest('fieldset');
                if (group) group.disabled = !rules.length;
            }
        }
        if (opt.permissionsLog) {
            opt.permissionsLog.innerHTML = '';
            if (!getPermissionAudit().length) {
                const empty = document.createElement('span');
                empty.className = 'ai-approved-empty';
                empty.textContent = '（本次运行还没有审批记录）';
                opt.permissionsLog.appendChild(empty);
            } else {
                const labels = {allow: '放行', ask: '审批', deny: '拒绝', classify: '分类'};
                for (const entry of getPermissionAudit().slice(-20).reverse()) {
                    const row = document.createElement('div');
                    row.className = 'ai-approved-row';
                    const badge = document.createElement('span');
                    badge.className = 'ai-perm-decision ' + entry.decision;
                    badge.textContent = (labels as Record<string, string>)[entry.decision] || entry.decision;
                    const text = document.createElement('span');
                    text.className = 'ai-approved-path';
                    text.textContent = entry.subject;
                    const source = document.createElement('span');
                    source.className = 'ai-perm-cwd';
                    source.textContent = (AUDIT_SOURCE_LABELS as Record<string, string>)[entry.source] || entry.source || '';
                    const time = document.createElement('span');
                    time.className = 'ai-perm-time';
                    time.textContent = new Date(entry.at).toLocaleTimeString();
                    const actions = document.createElement('span');
                    actions.className = 'ai-perm-row-actions';
                    const pattern = auditRulePattern(entry);
                    if (pattern) {
                        for (const behavior of ['allow', 'ask', 'deny'] as RuleBehavior[]) {
                            const button = document.createElement('button');
                            button.type = 'button';
                            button.className = 'ai-perm-mini';
                            button.textContent = '+' + behavior;
                            button.addEventListener('click', () => {
                                addProjectRule(entry.kind, behavior, pattern).then((added: any) => {
                                    flash(added
                                        ? '已加入项目规则：' + pattern + ' → ' + behavior
                                        : '项目规则已存在：' + pattern);
                                }).catch((e: any) => flash('保存失败：' + (((e as Error)?.message) || e), true));
                            });
                            actions.appendChild(button);
                        }
                    }
                    row.append(badge, text, source, time, actions);
                    opt.permissionsLog.appendChild(row);
                }
            }
        }
    }

    async function refreshPermissionEditors(force?: any) {
        if (!opt.permissionsAllow) return;
        const rules = await ensureProjectRules(force === true);
        opt.permissionsAllow.value = formatRuleLines(rules, 'allow');
        if (opt.permissionsAsk) opt.permissionsAsk.value = formatRuleLines(rules, 'ask');
        if (opt.permissionsDeny) opt.permissionsDeny.value = formatRuleLines(rules, 'deny');
        renderProjectRuleTable();
    }

    function isPathApproved(session: any, path: any) {
        const key = aiPathKey(path);
        if ((getConfig().approvedPaths || []).some((item: any) => aiPathKey(item) === key)) return true;
        return !!(session && (session.approvedPaths || []).some((item: any) => aiPathKey(item) === key));
    }

    // 终端命令的会话级放行只存内存：重启应用或重新加载对话后需要重新授权。
    const commandApprovalRules = new Map();

    function commandRulesFor(session: any) {
        if (!session || !session.id) return [];
        return commandApprovalRules.get(session.id) || [];
    }

    function addCommandApprovalRule(session: any, rule: any) {
        if (!session || !session.id || !rule) return;
        const cwdKey = aiPathKey(rule.cwd);
        const command = rule.mode === 'exact' ? commandText(rule.command) : '';
        const signature = rule.mode === 'family' ? String(rule.signature || '') : '';
        if (rule.mode === 'exact' && !command) return;
        if (rule.mode === 'family' && !signature) return;
        const list = commandRulesFor(session);
        const exists = list.some((item: any) => item.mode === rule.mode && item.cwdKey === cwdKey &&
            (item.mode === 'exact' ? item.command === command : item.signature === signature));
        if (exists) return;
        list.push({
            mode: rule.mode,
            command,
            signature,
            cwdKey,
            cwd: aiNormalizePath(rule.cwd),
            createdAt: Date.now(),
        });
        if (list.length > 30) list.splice(0, list.length - 30);
        commandApprovalRules.set(session.id, list);
    }

    function matchCommandApproval(session: any, command: any, cwd: any) {
        const rules = commandRulesFor(session);
        if (!rules.length) return null;
        return matchCommandRule(rules, command, aiPathKey(cwd));
    }

    // ---------- 项目级权限规则（<工作区>/.cadt/permissions.json） ----------

    function projectRulesPath(session?: any) {
        const root = projectRulesRoot(session);
        if (!root) return '';
        const dataRoot = workspaceDataRootSync(root);
        return dataRoot ? aiJoinPath(dataRoot, 'permissions.json') : '';
    }

    // 项目作用域是否存在（会话有工作区根）。与「规则文件在哪」分开：数据目录尚未
    // 确认时作用域仍然存在，审批卡仍要提供「本项目允许」。
    function hasProjectScope(session?: any) {
        return !!projectRulesRoot(session);
    }

    // 读侧与写侧必须同源：文件路径 / 缓存 key / 落盘 root 都经 projectRulesRoot（会话根），
    // 否则会话根 ≠ 窗口根时会出现「读 A 仓库的规则、写 B 仓库的文件」。
    function projectRulesKey(session?: any) {
        return aiWorkspaceKey(projectRulesRoot(session));
    }

    // 写侧的根（会话根）：aiProjectRoot 自批次 E 起接受可选 session（会话 workspace 优先），
    // 旧宿主是零参签名、多余实参被忽略 = 旧行为。缺 session 时用当前会话。
    function projectRulesRoot(session?: any) {
        const current = session || (typeof currentSession === 'function' ? currentSession() : null);
        return aiProjectRoot(current) || '';
    }

    let projectRulesCache = {key: '', rules: emptyPermissionRules(), at: 0};
    // 规则文件是读-改-写：连续添加/删除必须串行，否则后一次会把前一次的结果覆盖掉。
    const projectRuleWrites = createOrderedWriteQueue();
    let projectRulesMutation = Promise.resolve();
    const PROJECT_RULES_TTL = 3000;
    // 本窗若创建了权限设置域，退出前必须等它已入队的项目规则写入落定且未拒写。
    const unregisterProjectRulesClose = registerSettingsCloseCheck('ai-project-rules', () => projectRuleWrites.settle());
    void unregisterProjectRulesClose;

    function enqueueProjectRulesMutation(task: any) {
        const next = projectRuleWrites.enqueue(task);
        projectRulesMutation = projectRuleWrites.current();
        return next;
    }

    function currentProjectRules() {
        if (projectRulesCache.key !== projectRulesKey()) return emptyPermissionRules();
        return projectRulesCache.rules;
    }

    async function ensureProjectRules(force?: any, session?: any) {
        const key = projectRulesKey(session);
        const root = projectRulesRoot(session);
        let path = '';
        if (root) {
            try {
                path = aiJoinPath(await workspaceDataRoot(backend, root), 'permissions.json');
            } catch (e) {
                throw e;
            }
        }
        if (!path) {
            projectRulesCache = {key, rules: emptyPermissionRules(), at: Date.now()};
            return projectRulesCache.rules;
        }
        if (!force && projectRulesCache.key === key && Date.now() - projectRulesCache.at < PROJECT_RULES_TTL) {
            return projectRulesCache.rules;
        }
        let rules = emptyPermissionRules();
        try {
            const read = await readTextFile(path, 256 << 10);
            if (read && read.text && read.text.trim()) {
                const parsed = parseJson(read.text, null);
                if (parsed && typeof parsed === 'object') rules = normalizePermissionRules(parsed);
            }
        } catch (e) {
            // 文件不存在 / 没有工作区：按空规则处理
        }
        projectRulesCache = {key, rules, at: Date.now()};
        return rules;
    }

    async function saveProjectRules(rules?: any, session?: any) {
        const root = projectRulesRoot(session);
        if (!root) throw new Error('当前没有工作区，无法保存项目权限规则');
        const path = aiJoinPath(await workspaceDataRoot(backend, root), 'permissions.json');
        const payload = {
            version: PERMISSION_VERSION,
            command: rules.command,
            write: rules.write,
            web: rules.web,
        };
        const text = JSON.stringify(payload, null, 2) + '\n';
        noteSettingsWrite();
        if (typeof backend.AIProjectRulesWrite === 'function') {
            // 锁 + 原子写（后端先解析 JSON 校验、坏 JSON 拒绝且不动既有文件）：窗口内串行只挡
            // 本窗口的两条并发改，同工作区的另一个窗口仍在整份覆盖；读侧 3s TTL 缓存还会把
            // 被覆盖的结果读回来。写通道统一走这里。
            await backend.AIProjectRulesWrite(root, text);
        } else {
            // 旧宿主回落：目录先建、整份覆盖（.cadt 目录可能尚不存在）
            if (backend.AIEnsureDir) {
                try { await backend.AIEnsureDir(aiPathDir(path)); } catch (e) {} // 建目录失败由随后的写报错
            }
            await backend.SaveFile(path, text, 'lf', false, 'utf-8');
        }
        // 缓存 key 必须与落盘 root 同源（都经 session）：无参会退化成「当前会话」，
        // 后台会话写规则时会把结果缓存到当前会话的 key 下，3s TTL 内读到别人的规则。
        projectRulesCache = {key: projectRulesKey(session), rules: normalizePermissionRules({command: rules.command, write: rules.write, web: rules.web}), at: Date.now()};
        return path;
    }

    async function addProjectRule(kind: RuleKind, behavior: RuleBehavior, rule: string, session?: {id: string}) {
        return enqueueProjectRulesMutation(async () => {
            if (session && !isDisplayedGrantTarget(session.id)) throw new Error('授权会话已变化');
            const current = await ensureProjectRules(true, session);
            const next: RulesTable = normalizePermissionRules(current);
            const list = next[kind] && next[kind][behavior];
            const text = String(rule || '').trim();
            if (!list || !text) return false;
            if (list.some((item) => item.toLowerCase() === text.toLowerCase())) return false;
            list.push(text);
            if (session && !isDisplayedGrantTarget(session.id)) throw new Error('授权会话已变化');
            await saveProjectRules(next, session);
            renderPermissionSettings();
            refreshPermissionEditors().catch(() => {});
            return true;
        });
    }

return {
        AUDIT_SOURCE_LABELS,
        LOCAL_CLASSIFIER_STRICTNESS_NAMES,
        PERMISSION_KIND_LABELS,
        PROJECT_RULES_TTL,
        addCommandApprovalRule,
        addProjectRule,
        approvedGrantsOf,
        auditRulePattern,
        clearApprovedGrants,
        bindSessionGrantClear,
        commandApprovalRules,
        commandRulesFor,
        currentProjectRules,
        enqueueProjectRulesMutation,
        ensureProjectRules,
        hasApprovedGrants,
        hasProjectScope,
        isPathApproved,
        localClassifierTestTimer,
        matchCommandApproval,
        projectRuleRow,
        projectRulesCache,
        projectRulesKey,
        projectRulesMutation,
        projectRulesPath,
        refreshPermissionEditors,
        removeCommandApprovalRule,
        removeProjectRule,
        renderApprovedSettings,
        renderClassifierModelOptions,
        renderLocalClassifierSettings,
        renderLocalClassifierStatus,
        renderPermissionSettings,
        renderPluginToolSettings,
        renderProjectRuleTable,
        renderSemanticModelOptions,
        runLocalClassifierTest,
        scheduleLocalClassifierTest,
        saveProjectRules,
        settleProjectRulesForClose: () => projectRuleWrites.settle(),
        sessionRulePattern,
    };
}
