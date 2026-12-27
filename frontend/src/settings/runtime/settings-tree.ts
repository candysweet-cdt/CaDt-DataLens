// settings-tree.js：设置页 DOM → 可定位的设置树（app_control 的 get_settings_tree /
// set_setting_row / open_settings row 共用）。
// 行 id：控件自带 id 优先（如 ai-opt-subagent-depth），否则用「页 / 组 / 标题」的稳定哈希。
// 危险分级与可写判定与树同源：中/高危险项写入前要过动作审批，布局形态永久不可写。
// 纯逻辑（id 归一 / 分级 / 取值整形）不依赖 DOM，可单测。

// 行控件形态（controlKind 的产出；readonly/mixed/action 是 buildRow 的兜底分类）。
type SettingKind = 'none' | 'select' | 'textarea' | 'switch' | 'number' | 'text' | 'other' | 'readonly' | 'mixed' | 'action';
// 行危险分级（写前审批分级）。
type SettingsRisk = 'high' | 'medium' | 'low';
// 行内可写控件（fields 查询 input/select/textarea 的联合；按 kind 分支后 cast 取形状专属成员）。
type SettingsFormControl = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
// 设置行（buildSettingsTree 产出的可定位行；rowEl / control 是 DOM 引用，
// settingsRowSnapshot 只出可序列化字段）。
type SettingsRow = {
    id: string;
    pane: string;
    group: string;
    title: string;
    desc: string;
    kind: SettingKind;
    settable: boolean;
    protected: boolean;
    risk: SettingsRisk;
    riskReason: string;
    value: string;
    options: Array<{ value: string; label: string; }> | null;
    rowEl: Element;
    control: SettingsFormControl | null;
};
// 跨窗可序列化行快照（settingsRowSnapshot 的产出，AI 树与审批卡共用）。
type SettingsRowSnapshot = {
    id: string;
    pane: string;
    group: string;
    title: string;
    desc: string;
    kind: SettingKind;
    value: string;
    options: Array<{ value: string; label: string; }> | null;
    settable: boolean;
    protected: boolean;
    risk: SettingsRisk;
    riskReason: string;
};
// 设置树（panes 顺序与侧栏一致）。
type SettingsTree = {
    panes: Array<{ id: string; label: string; group: string; rows: SettingsRow[]; }>;
};


export const SETTINGS_RISK_LABELS: Record<SettingsRisk, string> = {low: '低', medium: '中', high: '高'};

// 布局形态只能由用户手动切换（用户硬规则）：树里可见，但永远不可由 AI 写。
// ai-opt-cognition：启停走 app_control 的 cognition_toggle（无条件审批卡）——树里可见，
// 但 set_setting_row 不得成为绕开那张审批卡的第二条写路径。
//
// 动作参数型控件：值在「点按钮那一刻」才被读取（导出选项 / 添加预设 / 搜索框 / 自测输入），
// 本身不是持久化设置。AI 写它们不会落盘、重绘即复原，却会以为改到了配置——统一标不可写，
// 掐掉这类「写成功但不持久」的假成功（设置写入审计）。
// opt-path-cmd：从未实现的占位开关（后端没有 SetPathCmd），控件已从设置页移除，留条目防止重新冒出来。
export const PROTECTED_SETTING_IDS = new Set([
    'ai-opt-display-mode', 'ai-opt-cognition',
    'ai-opt-export-keys', 'ai-opt-export-persona', 'ai-opt-preset', 'ai-opt-local-test',
    'ai-gen-preset', 'ai-gen-export-keys', 'ai-gen-import-replace',
    'run-template-lang', 'run-selftest-lang', 'plugin-market-search',
    'opt-path-cmd',
]);

// 高风险：安全姿态 / 执行权限 / 第三方代码 / 系统级注册。
// 注：`plugin-path-mode` 的控件与「市场数据源」已随插件中心迁为应用页面标签页，
// 不再出现在 buildSettingsTree 的扫描范围里（树只扫 .snav-item[data-pane] + .settings-pane）。
// 分级保留是有意的：一旦这些 id 以别的形态回到设置树，仍按高风险审批。
const HIGH_RISK_IDS = new Set([
    'ai-opt-default-scope', 'ai-opt-app-control', 'ai-opt-worklog',
    'ai-opt-auto-classifier', 'ai-opt-classifier-model',
    'ai-opt-local-linear', 'ai-opt-local-semantic', 'ai-opt-local-strictness', 'ai-opt-local-personalize',
    'ai-opt-subagent-max', 'ai-opt-subagent-depth', 'ai-opt-subagent-model',
    'ai-opt-mcp-enabled', 'ai-opt-export-keys',
    'plugin-path-mode',
    'orch-opt-final-review-default',
    'opt-file-assoc', 'opt-context-menu', 'opt-agent-skill', 'opt-path-cmd', 'opt-developer-mode',
    'opt-auto-start',
]);

// 按权限档路由的行：审批与否由权限策略表决定（full 直通 / edit·auto 审批 / read 拒绝），
// 不走通用的「低风险直接、中/高风险审批」。键 = 行 id，值 = permission-policy 的能力名；
// 路由函数在 ai/security/ai-app-approval.ts，经组合根注入 set_setting_row。
export const SCOPE_ROUTED_SETTING_IDS: Record<string, string> = {
    'opt-auto-start': 'app_autostart',
};

// 中风险：资源 / 保留 / 执行行为 / 上下文注入量。
const MEDIUM_RISK_IDS = new Set([
    'ai-opt-threshold', 'ai-opt-autocompact', 'ai-opt-context-slim',
    'ai-opt-tool-failure-max', 'ai-opt-subagent-rounds',
    'ai-opt-idle-timeout', 'ai-opt-retry-max', 'ai-opt-ask-timeout', 'ai-opt-ask-action',
    'ai-opt-tool-exec-enabled',
    'ai-opt-parallel-lite-read', 'ai-opt-parallel-scan', 'ai-opt-parallel-web',
    'ai-opt-parallel-write', 'ai-opt-parallel-spawn',
    'ai-opt-log-enabled', 'ai-opt-log-path',
    'ai-opt-skill-index-max', 'ai-opt-inject-agents', 'ai-opt-agents-budget', 'ai-opt-inject-memory', 'ai-opt-inject-envvars',
    'run-cwd', 'run-timeout', 'run-dirty-mode',
    'opt-activity-retention', 'opt-auto-update',
    'plugin-market-source-mode',
    'envvar-encrypted',
    'lifecycle-enabled',
    'orch-opt-max-parallel', 'orch-opt-max-attempts', 'orch-opt-batch-timeout',
    'orch-opt-audit-idle', 'orch-opt-budget',
]);

// 审批卡上的警示文案（高风险项必须能说清为什么危险）。

const RISK_REASONS: Record<string, string> = {
    'ai-opt-default-scope': '新建会话的默认权限档位，影响之后所有 AI 会话能做什么',
    'ai-opt-app-control': '应用操作工具开关，直接决定 AI 能否操作界面与创建群聊',
    'ai-opt-auto-classifier': '云端分类器复核开关，影响命令审批的放行判定',
    'ai-opt-classifier-model': '云端复核所用模型，影响审批判定质量与费用',
    'ai-opt-local-linear': '端侧线性分类器开关，影响命令自动放行判定',
    'ai-opt-local-semantic': '端侧语义分类器开关，影响命令自动放行判定',
    'ai-opt-local-strictness': '分类器严格度：调低会让更多命令直接放行',
    'ai-opt-local-personalize': '个性化学习会根据你的审批习惯改变放行边界',
    'ai-opt-parallel-lite-read': '轻量读并行上限，放宽会让 AI 同一批并发更多文件读取',
    'ai-opt-parallel-scan': '重扫描并行上限，放宽会让多个工作区扫描同时抢占资源',
    'ai-opt-parallel-web': '网络只读并行上限，放宽会让 AI 同时发出更多网络请求',
    'ai-opt-parallel-write': '路径写并行上限，放宽会让 AI 同一批发起更多写操作',
    'ai-opt-parallel-spawn': '后台派单并行上限，放宽会让 AI 同时派出更多子代理',
    'ai-opt-subagent-max': '子代理并发上限，放宽会让 AI 同时派出更多代理',
    'ai-opt-subagent-depth': '子代理层级上限，放宽会让 AI 更深地自我派发',
    'ai-opt-subagent-model': '子代理默认模型，影响子代理的成本与能力',
    'ai-opt-mcp-enabled': 'MCP 客户端总开关，接入第三方工具执行能力',
    'ai-opt-export-keys': '配置导出会包含 API Key 明文',
    'plugin-path-mode': '插件目录模式：插件代码将以应用权限运行',
    'opt-file-assoc': '注册系统文件关联（写注册表）',
    'opt-context-menu': '注册资源管理器右键菜单（写注册表）',
    'opt-auto-start': '开机自启会写入系统启动项（注册表），登录后在通知区域启动程序',
    'opt-agent-skill': '写入全局 Agent Skill 目录',
    'opt-path-cmd': '把 datalens 命令加入用户 PATH',
    'opt-developer-mode': '开发者模式会记录更多调试信息并开放调试入口',
    'ai-opt-threshold': '上下文压缩阈值，调高可能让模型在超窗前仍不收口',
    'ai-opt-autocompact': '自动压缩会改写会话上下文（摘要 + 截止点）',
    'ai-opt-context-slim': '实时瘦身会剔除旧轮思考与大输出',
    'ai-opt-tool-failure-max': '工具熔断阈值，调高或关闭会让工具失败循环持续更久',
    'ai-opt-tool-exec-enabled': '工具并行与熔断总开关，关闭会让多工具退为逐条串行并停用失败熔断',
    'ai-opt-subagent-rounds': '子代理默认轮次，放宽会增加调用与耗时',
    'ai-opt-inject-agents': 'AGENTS.md 全文注入会增加每轮上下文与费用',
    'ai-opt-agents-budget': 'AGENTS.md 注入预算（KiB）：超出部分不注入并回显缺口',
    'ai-opt-inject-memory': 'MEMORY.md 索引注入会增加每轮上下文',
    'ai-opt-inject-envvars': '环境变量名列表会发送给模型',
    'run-cwd': '脚本相对路径的执行目录',
    'run-timeout': '运行超时（关闭后长驻命令会一直占用）',
    'opt-activity-retention': '操作留痕保留月数，调小会更早删除审计记录',
    'plugin-market-source-mode': '插件市场数据源（Gitee / GitHub）',
    'envvar-encrypted': '环境变量存储与加密方式',
    'lifecycle-enabled': '总开关控制「生命周期钩子自动执行」：覆盖软件启动、打开/关闭工作区、会话起轮、工具前后、权限请求、停止生成等 10 个事件',
    'orch-opt-final-review-default': '编排默认关闭终审会少最后一道整体质量关卡',
    'orch-opt-max-parallel': '编排默认并发越高，同时改文件与消耗 token 的速度越快',
    'orch-opt-max-attempts': '编排自动重试次数影响返工成本',
    'orch-opt-batch-timeout': '编排单批超时影响卡住批次占用时间',
    'orch-opt-audit-idle': '编排审计静默阈值过低会误报、过高会晚发现卡死',
    'orch-opt-budget': '编排默认 token 预算是成本熔断线',
};

// ===== 设置行风险分级 =====
/** @param {string} [id] @returns {SettingsRisk} */
export function classifySettingsRisk(id?: string): SettingsRisk {
    const key = String(id || '');
    if (HIGH_RISK_IDS.has(key)) return 'high';
    if (MEDIUM_RISK_IDS.has(key)) return 'medium';
    if (/^ai-opt-subagent-choice/.test(key)) return 'high';
    return 'low';
}

/** @param {string} [id] @returns {string} */
export function settingsRiskReason(id?: string): string {
    return RISK_REASONS[String(id || '')] || '';
}

/** @param {string} text @returns {string} */
function fnv1a(text: string): string {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return ('00000000' + (hash >>> 0).toString(16)).slice(-8);
}

// ===== 行 id 与文本提取 =====
// 行 id：控件 id 优先；无 id 的行用确定性哈希（同一页/组/标题永远得到同一个 id）。
/** @param {{pane: string, group: string, title: string, controlId?: string}} parts @returns {string} */
export function settingsRowId({pane, group, title, controlId}: {pane: string, group: string, title: string, controlId?: string}): string {
    const raw = String(controlId || '').trim();
    if (raw) return raw;
    return 'set-' + fnv1a([pane, group, title].join('|'));
}

/** @param {Element | null} el @returns {string} */
function textOf(el: Element | null): string {
    return el && el.textContent ? el.textContent.replace(/\s+/g, ' ').trim() : '';
}

/**
 * 标题文本：去掉标题右侧的徽标（如「实验性」的 .mi-badge），否则设置树里的标题会拼成
 * 「随对话更新标题实验性」。
 * @param {Element | null} el
 * @returns {string}
 */
function titleTextOf(el: Element | null): string {
    if (!el) return '';
    if (!el.querySelector('.mi-badge, .ap-badge')) return textOf(el);
    const clone = el.cloneNode(true) as Element;
    clone.querySelectorAll('.mi-badge, .ap-badge').forEach((n) => n.remove());
    return textOf(clone);
}

// ===== 控件类型与值描述 =====
/** @param {SettingsFormControl | null} control @returns {SettingKind} */
function controlKind(control: SettingsFormControl | null): SettingKind {
    if (!control) return 'none';
    const tag = String(control.tagName || '').toUpperCase();
    if (tag === 'SELECT') return 'select';
    if (tag === 'TEXTAREA') return 'textarea';
    const type = String(control.type || '').toLowerCase();
    if (type === 'checkbox') return 'switch';
    if (type === 'number') return 'number';
    if (type === 'text' || type === 'password' || type === 'search' || !type) return 'text';
    return 'other';
}

/** @param {SettingKind} kind @param {SettingsFormControl | null} control @returns {string} */
export function describeSettingsValue(kind: SettingKind, control: SettingsFormControl | null): string {
    if (!control) return '';
    if (kind === 'switch') return ( (control) as (HTMLInputElement)).checked ? '开启' : '关闭';
    if (kind === 'select') {
        const select =  (control) as (HTMLSelectElement);
        const option = select.selectedOptions && select.selectedOptions[0];
        return String(control.value == null ? '' : control.value) + (option ? '（' + textOf(option) + '）' : '');
    }
    return String(control.value == null ? '' : control.value);
}

// 待写入值的展示形态（审批卡「原值 → 新值」用；select 带选项文案）。
/** @param {SettingKind} kind @param {SettingsFormControl | null} control @param {unknown} value @returns {string} */
export function describeSettingsInput(kind: SettingKind, control: SettingsFormControl | null, value: unknown): string {
    if (kind === 'switch') return value ? '开启' : '关闭';
    if (kind === 'select') {
        const option = [...((control &&  (control as (HTMLSelectElement)).options) || [])].find((item) => String(item.value) === String(value));
        return String(value == null ? '' : value) + (option ? '（' + textOf(option) + '）' : '');
    }
    return String(value == null ? '' : value);
}

// ===== 值归一与写回 =====
// 把模型给的值整形到控件可接受的形式；非法值返回错误而不是静默钳制。
/** @param {SettingKind} kind @param {SettingsFormControl | null} control @param {unknown} raw @returns {{ok: true, value: string | number | boolean} | {ok: false, error: string}} */
export function coerceSettingsValue(kind: SettingKind, control: SettingsFormControl | null, raw: unknown): { ok: true; value: string | number | boolean; } | { ok: false; error: string; } {
    if (!control) return {ok: false, error: '该行没有可写控件'};
    if (kind === 'switch') {
        const text = String(raw == null ? '' : raw).trim().toLowerCase();
        if (['true', 'on', '1', '开', '开启', '是', 'yes'].includes(text)) return {ok: true, value: true};
        if (['false', 'off', '0', '关', '关闭', '否', 'no'].includes(text)) return {ok: true, value: false};
        return {ok: false, error: '开关只接受 true / false（或 开 / 关）'};
    }
    if (kind === 'select') {
        const text = String(raw == null ? '' : raw).trim();
        const options = [...(( (control) as (HTMLSelectElement)).options || [])];
        const byValue = options.find((option) => String(option.value) === text);
        if (byValue) return {ok: true, value: String(byValue.value)};
        const byLabel = options.find((option) => textOf(option) === text);
        if (byLabel) return {ok: true, value: String(byLabel.value)};
        return {ok: false, error: '取值不在可选项内；可用：' + options.map((option) => String(option.value)).join(' / ')};
    }
    if (kind === 'number') {
        const num = Number(raw);
        if (!Number.isFinite(num)) return {ok: false, error: '需要数字'};
        // kind=number 时控件必是数字输入（buildRow 分类保证），cast 取 min/max
        const numInput =  (control) as (HTMLInputElement);
        const min = Number(numInput.min);
        const max = Number(numInput.max);
        if (String(numInput.min || '') !== '' && Number.isFinite(min) && num < min) {
            return {ok: false, error: '不能小于 ' + min};
        }
        if (String(numInput.max || '') !== '' && Number.isFinite(max) && num > max) {
            return {ok: false, error: '不能大于 ' + max};
        }
        return {ok: true, value: num};
    }
    if (kind === 'text' || kind === 'textarea') {
        const text = String(raw == null ? '' : raw);
        const maxlength = Number(( (control) as (HTMLInputElement | HTMLTextAreaElement)).maxLength);
        if (Number.isFinite(maxlength) && maxlength > 0 && text.length > maxlength) {
            return {ok: false, error: '文本超过长度上限 ' + maxlength};
        }
        return {ok: true, value: text};
    }
    return {ok: false, error: '该控件类型不支持由 AI 写入'};
}

// 写入控件并触发 change：走设置页原有的校验 / 持久化 / 刷新通路，不另开一条写入口。
/** @param {SettingKind} kind @param {SettingsFormControl} control @param {unknown} value */
export function applySettingsValue(kind: SettingKind, control: SettingsFormControl, value: unknown) {
    if (kind === 'switch') ( (control) as (HTMLInputElement)).checked = !!value;
    else control.value = String(value);
    control.dispatchEvent(new Event('change', {bubbles: true}));
}

// ===== 单行构建 =====
/** @param {string} pane @param {string} group @param {Element} rowEl @returns {SettingsRow} */
function buildRow(pane: string, group: string, rowEl: Element): SettingsRow {
    const titleEl = rowEl.querySelector('.set-main .set-title');
    const descEl = rowEl.querySelector('.set-main .set-desc');
    const title = titleTextOf(titleEl) || textOf(rowEl).slice(0, 40) || '（未命名）';
    const desc = textOf(descEl).slice(0, 160);
    const controlBox = rowEl.querySelector('.set-control');
    const fields = controlBox
        ? [...( (controlBox.querySelectorAll('input, select, textarea')) as (NodeListOf<SettingsFormControl>))].filter((el) => String(el.type || '').toLowerCase() !== 'file')
        : [];
    const buttons = controlBox ? [...controlBox.querySelectorAll('button')] : [];
    
    let kind: SettingKind = 'readonly';
    
    let control: SettingsFormControl | null = null;
    if (fields.length === 1) {
        control = fields[0];
        kind = controlKind(control);
    } else if (fields.length > 1) {
        kind = 'mixed';
    } else if (buttons.length) {
        kind = 'action';
    }
    const controlId = (control && control.id) || (buttons[0] && buttons[0].id) || '';
    const id = settingsRowId({pane, group, title, controlId});
    const settable = !!control && ['switch', 'select', 'number', 'text', 'textarea'].includes(kind) && !control.disabled;
    return {
        id,
        pane,
        group,
        title,
        desc,
        kind,
        settable,
        protected: PROTECTED_SETTING_IDS.has(id),
        risk: classifySettingsRisk(id),
        riskReason: settingsRiskReason(id),
        value: describeSettingsValue(kind, control),
        // kind=select 时 fields.length===1 必有 control（buildRow 分类保证），cast 取 options
        options: kind === 'select' ? [...( (control) as (HTMLSelectElement)).options].map((option) => ({value: String(option.value), label: textOf(option)})) : null,
        rowEl,
        control,
    };
}

// ===== 整棵设置树扫描 =====
// 树构建：导航分组 → 每个 pane 的组标题 / 行；id 冲突加 -2 后缀（同一算法在查找时复用）。
/** @param {Document | null} [root] @returns {SettingsTree} */
export function buildSettingsTree(root?: Document | null): SettingsTree {
    const doc = root || (typeof document !== 'undefined' ? document : null);
    if (!doc || typeof doc.querySelectorAll !== 'function') return {panes: []};
    
    const panes: SettingsTree['panes'] = [];
    const seenPanes = new Set();
    const usedIds = new Set();
    for (const navEl of ( (doc.querySelectorAll('.snav-item[data-pane]')) as (NodeListOf<HTMLElement>))) {
        const pane = String(navEl.dataset.pane || '');
        if (!pane || seenPanes.has(pane)) continue;
        seenPanes.add(pane);
        // closest 的两次调用是独立表达式，TS 不跨调用窄化，先落地再判空
        const parentGroup = navEl.closest('.snav-group');
        const parentLabel = navEl.classList.contains('snav-child')
            ? textOf(parentGroup && parentGroup.querySelector('.snav-parent'))
            : '';
        const paneEl = doc.querySelector('.settings-pane[data-pane="' + pane + '"]');
        
        const rows: SettingsRow[] = [];
        if (paneEl) {
            let group = '';
            for (const el of paneEl.querySelectorAll('.set-group-title, .set-row')) {
                if (el.classList.contains('set-group-title')) {
                    group = textOf(el);
                    continue;
                }
                const row = buildRow(pane, group, el);
                let id = row.id;
                let dup = 2;
                while (usedIds.has(id)) id = row.id + '-' + dup++;
                row.id = id;
                usedIds.add(id);
                rows.push(row);
            }
        }
        panes.push({id: pane, label: textOf(navEl) || pane, group: parentLabel, rows});
    }
    return {panes};
}

// ===== 行查找与快照 =====
/** @param {string} [id] @param {Document | null} [root] @returns {(SettingsRow & {paneLabel: string}) | null} */
export function findSettingsRow(id?: string, root?: Document | null): (SettingsRow & { paneLabel: string; }) | null {
    const key = String(id || '');
    if (!key) return null;
    const {panes} = buildSettingsTree(root);
    for (const pane of panes) {
        for (const row of pane.rows) {
            if (row.id === key) return {...row, paneLabel: pane.label};
        }
    }
    return null;
}

// 返回面只出可序列化字段（DOM 引用留给 set_setting_row / open_settings 行内使用）。
/** @param {SettingsRow | null} row @returns {SettingsRowSnapshot | null} */
export function settingsRowSnapshot(row: SettingsRow | null): SettingsRowSnapshot | null {
    if (!row) return null;
    return {
        id: row.id,
        pane: row.pane,
        group: row.group,
        title: row.title,
        desc: row.desc,
        kind: row.kind,
        value: row.value,
        options: row.options,
        settable: row.settable && !row.protected,
        protected: row.protected,
        risk: row.risk,
        riskReason: row.riskReason,
    };
}
