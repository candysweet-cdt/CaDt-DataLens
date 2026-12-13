// ai-desktop-control.js：桌面控制（Computer Use）——会话级启用 + 控制模式声明。
//
// 用户重设计（取代 desktop-mcp.md §5.2 的「应用级单飞 + 懒加载揭示」）：
//   ① 安装（应用级）：外部工具页一个「启用桌面控制」开关，安装按钮一键写入 mcp.json 行
//      并勾选白名单工具（未安装时开关呈禁用态）；
//   ② 会话启用（session.desktopEnabled，与 planMode / worktree 同族的会话字段）：用户点
//      权限面板开关（二次确认）或 AI 经 app_control 的 request_desktop_control 申请
//      （危险审批卡，全档必弹）后置真；关闭不弹；
//   ③ 控制模式（windows_control_mode 工具，进出都不审批）：模型声明进入后，白名单桌面
//      工具才全量注入工具表，面板顶部挂「AI 正在控制你的电脑」跑马灯；退出即移除。
//
// 相对旧模型的两点简化（用户裁决）：
//   · 取消应用级单飞：授权按会话独立，允许多个会话同时启用；
//   · 取消 windows_desktop 懒加载揭示：控制模式本身就是显式闸，再叠一层两次往返的揭示只会
//     让模型多看一个前置、并吃到「同一条消息并行调用必被拒一次」的坑。成本只在控制模式期间
//     支付（7 份 schema），退出即从工具表移除。
//
// 控制模式状态只存内存（不落盘）：应用重启即清空——「AI 正在控制你的电脑」不允许跨重启
// 静默延续。会话启用状态落 session 字段，随会话存档。
// 判定只认 server 名（def.mcpServer === 'windows'），绝不读 annotations、不猜描述。

import {desktopGuidance, desktopTaskProfile} from './desktop-guidance.ts';
import {createDesktopCoach} from './desktop-coach.ts';

export const DESKTOP_MCP_SERVER = 'windows';

// 桌面工具公开名前缀：mcp__<server>__<raw>（internal/mcp/mcp_name.go 的纯函数映射）。
export function isDesktopToolName(name?: any) {
    return typeof name === 'string' && name.startsWith('mcp__' + DESKTOP_MCP_SERVER + '__');
}

// MCP 快照工具 def（ai-mcp.js mcpToolToDef 形态）判定：只认 server 字段。
export function isDesktopToolDef(def?: any) {
    return !!(def && def.mcpServer === DESKTOP_MCP_SERVER);
}

// windows-mcp 0.8.9 的 21 个工具 + 本地补丁新增的 Find，共 22 个。
// 权威清单在 Go 侧 internal/desktopmcp.AllTools（安装时按它写 enabledTools），这里保留一份
// 只用于「还没拿到后端 plan 时的预览 / 浏览器 mock 降级」；两侧一致性由
// internal/desktopmcp/desktopmcp_test.go 与 test/ai/ai-desktop-control.test.ts 对账。
export const DESKTOP_ALL_TOOLS = Object.freeze([
    'Snapshot', 'Screenshot', 'DisplayInventory', 'Click', 'Type', 'Scroll', 'Move',
    'Shortcut', 'Wait', 'WaitFor', 'Find', 'Clipboard', 'Scrape', 'MultiSelect', 'MultiEdit',
    'App', 'Notification', 'Process', 'PowerShell', 'FileSystem', 'Registry', 'ControlStatus',
]);

// 高风险工具：能执行命令、改系统、批量写或弹系统级提示。
// 用户裁决：默认**全部勾选**（装好即可用），所以风险不靠默认值兜，
// 而是靠设置页逐项开关 + 一句标注，让「取消勾选」这件事可发现。
export const DESKTOP_HIGH_RISK_TOOLS = Object.freeze([
    'PowerShell', 'FileSystem', 'Registry', 'Process', 'App', 'Clipboard', 'MultiEdit', 'Notification',
]);

// 上游默认 env（原始方案 §2）；人机争用走上游默认 USER_CONTROL（10s 内物理输入优先）。
export const DESKTOP_SERVER_ENV = Object.freeze({
    WINDOWS_MCP_SCREENSHOT_SCALE: '0.75',
    WINDOWS_MCP_DISABLE_FLASH: '1',
    WINDOWS_MCP_SCREENSHOT_BACKEND: 'auto',
    WINDOWS_MCP_MAX_TREE_ELEMENTS: '500',
    WINDOWS_MCP_WATCHDOG: 'off',
    ANONYMIZED_TELEMETRY: 'false',
});

// 写入 mcp.json 的服务器行（二次改造：内置 wheel + 默认全选）。
// 命令用 uvx --from <内置 wheel>：代码来源固定为随 exe 分发的 0.8.9 wheel，
// 依赖仍由 uv 解析下载（首次约 100–190 MB）；--from 的实现见 internal/desktopmcp。
// plan 来自后端 MCPDesktopPlan()（含真实 wheel 绝对路径、上游工具清单与 notes）；
// 没拿到 plan 时（浏览器 mock / 首帧预览）用 DESKTOP_ALL_TOOLS 与占位路径降级。
// --no-control（实机裁决）：上游 --control 用 WH_KEYBOARD_LL/WH_MOUSE_LL
// 低级钩子做「桌面所有权」，AI 操作期间吞全部物理输入，实测会把 Alt+Tab /
// Win+Shift+S 等系统组合键卡死到 server 进程退出；授权语义由本应用的会话开关承担。
// 不再传 --tools：工具可见性统一由 enabledTools（应用侧勾选）控制，用户才能逐项开关。
export function desktopServerConfigRow(plan?: any) {
    const tools = Array.isArray(plan && plan.tools) && plan.tools.length
        ? plan.tools.map((tool?: any) => (typeof tool === 'string' ? tool : String(tool && tool.name || ''))).filter(Boolean)
        : DESKTOP_ALL_TOOLS.slice();
    const wheelPath = String((plan && plan.wheelPath) || '').trim();
    const from = wheelPath || '<内置组件路径>';
    return {
        command: String((plan && plan.command) || 'uvx'),
        args: Array.isArray(plan && plan.args) && plan.args.length && wheelPath
            ? plan.args.slice()
            : ['--from', from, 'windows-mcp', 'serve', '--no-control'],
        env: Object.assign({}, DESKTOP_SERVER_ENV),
        enabled: true,
        enabledTools: Array.isArray(plan && plan.enabledTools) && plan.enabledTools.length
            ? plan.enabledTools.slice()
            : tools.slice(),
        startupTimeoutMs: Number((plan && plan.startupTimeoutMs) || 600000),
        notes: String((plan && plan.notes) || '').trim() || DESKTOP_SERVER_NOTES,
    };
}

// 无 plan 时的 notes 兜底（权威文案在 Go 侧 internal/desktopmcp.serverNotes；两处说的是同一套约定，
// 与 wheel 里的工具描述、ai-tool-defs.ts 的桌面工具链一起改——只改一处会被另外几处抵消）。
const DESKTOP_SERVER_NOTES = '桌面控制（Computer Use）：第三方原生窗口的 GUI 自动化，工具在用户开启会话授权并'
    + '进入控制模式后才可用。目标窗口和控件名称明确时直接 Find(window=…, query=…, exact=true, action="click")，'
    + '不必先 Snapshot；要看布局或控件坐标用 Snapshot(window=…)（只对目标窗口建树，文本里是控件名称和坐标，'
    + 'Click/Type 用 loc=[x,y]）。label=编号 只在 Snapshot(window=…, use_vision=True) 返回带标注截图之后才可用，'
    + '文本树里没有编号，没见过截图就传的编号会被拒绝；只看画面用 Screenshot，'
    + 'Screenshot / Snapshot 返回的画面会自动附进对话，不必再调 read_image，'
    + '等窗口切到前台用 WaitFor(condition="active_window", window_name=…)，页面正文用 Scrape(use_dom=True)。'
    + '删除、发送、确认这类不可逆的按钮，先 Find(action="list") 确认只有一个匹配再点。'
    + '只操作用户明确要求的目标窗口，一次任务结束就停，并调 windows_control_mode 退出交还控制权。';

// 内置默认使用约定的历史全文，只收前端这一支写过的：无 plan 时的兜底文案（当前版与前几版），
// 以及内嵌 wheel 之前由前端直接写进 mcp.json 的三版（2026-11，PyPI 形态时期）。Go 侧的历次文案
// 随 plan.builtinNotes 下发，不在这里重复。改兜底文案时把旧的那一版挪到下面第二项起。
export const DESKTOP_BUILTIN_NOTES = Object.freeze([
    DESKTOP_SERVER_NOTES,
    '桌面控制（Computer Use）：第三方原生窗口的 GUI 自动化，工具在用户开启会话授权并进入控制模式后才可用。'
        + '目标窗口和控件名称明确时直接 Find(window=…, query=…, exact=true, action="click")，'
        + '不必先 Snapshot；需要控件编号或看布局用 Snapshot(window=…)（只对目标窗口建树，元素带编号，'
        + 'Click/Type/Scroll 传 label=编号 比坐标稳），只看画面用 Screenshot，'
        + '等窗口切到前台用 WaitFor(condition="active_window", window_name=…)，页面正文用 Scrape(use_dom=True)。'
        + '删除、发送、确认这类不可逆的按钮，先 Find(action="list") 确认只有一个匹配再点。'
        + '宿主会把返回的图片存成 PNG 并给出绝对路径，用 read_image 打开即可看到画面。'
        + '只操作用户明确要求的目标窗口，一次任务结束就停，并调 windows_control_mode 退出交还控制权。',
    '桌面控制（Computer Use）：第三方原生窗口的 GUI 自动化，工具在用户开启会话授权并进入控制模式后才可用。'
        + '看画面用 Screenshot 或 Snapshot(use_vision=True)（元素带编号，Click/Type/Scroll 传 label=编号 比坐标稳），页面正文用 Scrape(use_dom=True)。'
        + '宿主会把返回的图片存成 PNG 并给出绝对路径，用 read_image 打开即可看到画面。'
        + '只操作用户明确要求的目标窗口，一次任务结束就停，并调 windows_control_mode 退出交还控制权。',
    '桌面控制（Computer Use）：第三方原生窗口的 GUI 自动化。'
        + '工具白名单含观察组、输入组与截图（Screenshot / Snapshot 看画面，Click / Type / Move / Scroll / Shortcut 操作，Clipboard 读写剪贴板；无 Registry / Process / App / PowerShell / FileSystem）。'
        + '想知道屏幕上是什么：调 Screenshot（快照 + 画面，可用 display=[0] 选显示器、region=[left,top,right,bottom] 只截一块）或 Snapshot(use_vision=True)（连可交互元素一起给）。'
        + '宿主会把返回的图片存成 PNG 并在文本里给出绝对路径，用 read_image 打开该路径即可看到画面。'
        + '首次启动 uvx 会下载 Python 3.14 解释器与依赖（约 100 MB，耗时数分钟，启动超时已放宽到 10 分钟；下载完成后启动只需几秒）。'
        + '只操作用户明确要求的目标窗口，一次任务结束就停，不要顺手点别的东西；任务结束时调 windows_control_mode 退出，让用户知道控制已交还。',
    '桌面控制（Computer Use）：第三方原生窗口的 GUI 自动化。'
        + '工具白名单只含观察组与输入组（无 Screenshot：宿主客户端暂不能显示 MCP 图像结果；无 Registry/Process/App/PowerShell/FileSystem）。'
        + '首次启动 uvx 会下载 Python 3.14 解释器与依赖（约 100 MB，耗时数分钟，启动超时已放宽到 10 分钟；下载完成后启动只需几秒）。'
        + '只操作用户明确要求的目标窗口，一次任务结束就停，不要顺手点别的东西；任务结束时调 windows_control_mode 退出，让用户知道控制已交还。',
    '桌面控制（Computer Use）：第三方原生窗口的 GUI 自动化。'
        + '工具白名单只含观察组与输入组（无 Screenshot：宿主客户端暂不能显示 MCP 图像结果；无 Registry/Process/App/PowerShell/FileSystem）。'
        + '首次启动 uvx 会下载 Python 3.14 解释器与依赖（约 100 MB，耗时数分钟，启动超时已放宽到 10 分钟；下载完成后启动只需几秒）。'
        + '授权语义由宿主的「桌面」开关承担：只操作用户明确要求的目标窗口，一次任务结束就停，不要顺手点别的东西。'
        + '本行写入后默认停用：先在服务器上勾选工具，再在 AI 输入框点亮「桌面」（仅本会话生效，重启失效）。',
]);

// isBuiltinDesktopNotes：这行 notes 是否仍原样是某条内置默认使用约定（没被用户写过或改过）。
// 只认全文相等：用户在默认文案上加一句自己的约定，也算用户的东西。
export function isBuiltinDesktopNotes(notes: any, plan?: any): boolean {
    const text = String((notes === undefined || notes === null) ? '' : notes).trim();
    if (!text) return false;
    const fromPlan = Array.isArray(plan && plan.builtinNotes) ? plan.builtinNotes : [];
    return fromPlan.some((item: any) => typeof item === 'string' && item.trim() === text)
        || DESKTOP_BUILTIN_NOTES.includes(text);
}

// mergeDesktopConfigRow：「安装 / 更新配置」要写回 mcp.json 的 windows 行。
// 新默认行打底，保留用户自己的东西：
//   · existing 上的其他字段原样带过去；
//   · enabledTools —— 非空时保留（空数组是「一个都不给」，见 desktopConfigNeedsUpgrade）；
//   · notes —— 仍是内置默认文案时换成当前默认，用户自己写过或在默认文案上改过的一律保留
//     （旧实现整字段覆盖，用户写的约定每点一次「更新配置」就被冲掉一次）。
export function mergeDesktopConfigRow(existing: any, plan?: any) {
    const fresh = desktopServerConfigRow(plan);
    if (!existing || typeof existing !== 'object') return fresh;
    const row = Object.assign({}, existing, fresh);
    const kept = Array.isArray(existing.enabledTools) ? existing.enabledTools : [];
    if (kept.length) row.enabledTools = kept.slice();
    if (typeof existing.notes === 'string' && existing.notes.trim() && !isBuiltinDesktopNotes(existing.notes, plan)) {
        row.notes = existing.notes;
    }
    return row;
}

// desktopConfigNeedsUpgrade：已有 mcp.json 行是否是旧形态，需要就地升级。
// 触发条件（任一）：
//   · args 缺 --no-control —— 上游 --control 的 LL 键鼠钩子会吞系统组合键，且会弹
//     「AI is about to take control of this computer」接管确认窗（用户实测）；
//   · args 缺 --from —— 旧形态从 PyPI 现拉 windows-mcp，而不是用随 exe 分发的内置 wheel；
//   · command 不是 uvx；
//   · enabledTools 为空 —— 空数组语义是「一个都不给」，等于装了却不能用；
//   · --from 指向的 wheel 与后端 plan 给的当前版本路径不一致 —— 版本升级后配置没跟上
//     （审查：只靠 Go 侧自愈补不回旧路径，必须引导用户更新配置）。
// 注意：**不**拿「是否等于全量清单」当升级条件——用户逐项取消勾选是正常操作，不能被反复判脏。
export function desktopConfigNeedsUpgrade(row?: any, plan?: any) {
    if (!row || typeof row !== 'object') return false;
    const args = Array.isArray(row.args) ? row.args : [];
    if (!args.includes('--no-control')) return true;
    if (!args.includes('--from')) return true;
    if (String(row.command || '') !== 'uvx') return true;
    const have = Array.isArray(row.enabledTools) ? row.enabledTools : [];
    if (have.length === 0) return true;
    // 版本比对只在后端给出 wheelPath 时做（浏览器 mock / 旧后端拿不到 plan 时跳过）
    const expected = String((plan && plan.wheelPath) || '').trim();
    if (expected) {
        const index = args.indexOf('--from');
        const from = index >= 0 ? String(args[index + 1] || '').trim() : '';
        if (from && from !== expected) return true;
    }
    return false;
}

// ===== 可用性五态 =====
// 旧代码用 `installedCount()`（快照里 windows 工具数 > 0）当「装了没」的判据。这只对
// 一半情况成立：server 启动失败（uv 缺失 / 依赖下载失败 / wheel 被存储清理删掉）时
// 工具数同样是 0，于是一台「已安装 + 开关已开 + 工具全勾」的机器被回成
// 「桌面控制尚未安装：请点『安装』」——用户照着做，界面上根本没有安装按钮（卡片自
// 是「开关即安装」，只在旧配置时才出现「更新配置」）。
// 真身要看两处：mcp.json 里有没有 windows 行，以及 MCP 快照里该 server 的 state/工具数。
export const DESKTOP_AVAILABILITY = Object.freeze({
    // mcp.json 没有 windows 行：真的没装
    NOT_INSTALLED: 'not-installed',
    // 有行，但 MCP 总开关关闭 / 该行 enabled=false / enabledTools 为空（server 不会启动）
    DISABLED: 'disabled',
    // 有行且启用，但 server 没连上（state=failed 或 closed，带失败原因）
    FAILED: 'failed',
    // 正在连（state=connecting / reconnecting）：首次要下载依赖，可能要等几分钟
    STARTING: 'starting',
    // 已连上且工具已注册：可以走审批 → 进入控制模式
    READY: 'ready',
});

function clipText(text?: any, max?: any) {
    const raw = String(text || '').replace(/\s+/g, ' ').trim();
    if (raw.length <= max) return raw;
    return raw.slice(0, max) + '…';
}

// 选项已开启不代表子进程已就绪。只使用 MCP 快照，不为了刷新状态触发工具调用。
export function desktopWorkerStatus(row: any, snapshot: any): string {
    if (!row?.enabled) return '先勾选需要的工具，再打开开关。每个会话仍需单独授权。';
    if (snapshot?.enabled === false) return 'MCP 总开关已关闭，请在扩展服务中启用。';
    const server = snapshot?.servers?.find((s: any) => s.name === DESKTOP_MCP_SERVER);
    if (server?.reason === 'desktop-worker-stopped') return '执行器已停止。请核对上次操作结果，再手动重启。';
    if (server?.state === 'standby') return 'Go 执行器待命中，进入控制模式时启动，空闲 60 秒自动退出。';
    if (server?.state === 'failed' || server?.state === 'reconnecting') {
        return 'Go 执行器连接异常。' + clipText(server.lastError || '请检查是否已有其他桌面执行器运行。', 180);
    }
    if (server?.state === 'connected' && server.toolCount > 0) {
        return 'Go 执行器已连接，已注册 ' + server.toolCount + ' 项工具。每个会话仍需单独授权。';
    }
    return 'Go 执行器已启用，等待连接。';
}

// desktopAvailability 纯函数：把「配置行 + 快照 server + MCP 总开关」折算成一个态。
// input: {configRow, server, mcpEnabled, snapshotLoaded, configKnown}
//   · configRow 来自 MCPGetConfig().mcpServers.windows（读盘失败时传 null + configKnown=false）
//   · server 来自 MCPSnapshot 快照（{state, toolCount, lastError, reason}）
//   · configKnown=false 且没有 server 时不敢断言「没装」——宁可报「启动异常」，也不要
//     把一次读盘失败变成一句「去点安装」的错误指引。
export function desktopAvailability(input?: any) {
    const source = (input && typeof input === 'object') ? input : {};
    const row = (source.configRow && typeof source.configRow === 'object') ? source.configRow : null;
    const server = (source.server && typeof source.server === 'object') ? source.server : null;
    const state = server ? (String(server.state || '').trim() || 'closed') : 'unknown';
    const toolCount = Math.max(0, Math.round(Number((server && server.toolCount) || 0) || 0));
    const lastError = clipText(server && server.lastError, 300);
    const reason = clipText(server && server.reason, 120);
    const configKnown = source.configKnown !== false;
    const snapshotLoaded = source.snapshotLoaded !== false;
    const out = {
        kind: DESKTOP_AVAILABILITY.READY,
        worker: row?.args?.length === 1 && row.args[0] === '--desktop-worker',
        installed: true,
        state,
        toolCount,
        reason,
        lastError,
        detail: '',
    };
    if (!row && !server) {
        if (!configKnown && !snapshotLoaded) {
            // 配置与快照都没读到：不下「没装」的结论，按启动异常处理（文案会请用户去核对）
            return Object.assign(out, {kind: DESKTOP_AVAILABILITY.FAILED, installed: true, detail: '配置与运行状态都读取失败'});
        }
        return Object.assign(out, {kind: DESKTOP_AVAILABILITY.NOT_INSTALLED, installed: false});
    }
    // MCP 总开关关闭时 Go 侧不建运行态条目（ApplyConfig 提前返回），快照里看不到 server
    if (source.mcpEnabled === false && snapshotLoaded) {
        return Object.assign(out, {kind: DESKTOP_AVAILABILITY.DISABLED, detail: 'MCP 客户端总开关是关闭的'});
    }
    if (row && row.enabled === false) {
        return Object.assign(out, {kind: DESKTOP_AVAILABILITY.DISABLED, detail: 'windows 服务器行是停用状态（enabled=false）'});
    }
    if (row && Array.isArray(row.enabledTools) && row.enabledTools.length === 0) {
        return Object.assign(out, {kind: DESKTOP_AVAILABILITY.DISABLED, detail: '工具勾选为空（空数组 = 一个都不给，server 不会启动）'});
    }
    if (toolCount > 0) {
        return Object.assign(out, {kind: DESKTOP_AVAILABILITY.READY});
    }
    if (state === 'connecting' || state === 'reconnecting') {
        return Object.assign(out, {kind: DESKTOP_AVAILABILITY.STARTING});
    }
    return Object.assign(out, {kind: DESKTOP_AVAILABILITY.FAILED});
}

// desktopAvailabilityMessage：给 AI 看的完整说明（工具结果）。必须让模型能区分
// 「没装」与「装了没起来」，并原样带上 state 与失败原因——否则它会反复诱导用户去点
// 一个不存在的按钮。
// 修复指引只指向「一定存在」的入口：外部工具页的「启用桌面控制」开关始终在，关掉再
// 打开会重试安装；「更新配置」按钮只在旧配置（needsUpgrade）时才渲染，启动失败时通常
// 配置本身是好的、按钮并不存在，指过去又是一条死路（审查）。MCPDesktopDoctor
// 是 Wails 绑定、不是 AI 可调用工具，也不写进指引。
export function desktopAvailabilityMessage(avail?: any) {
    const kind = String((avail && avail.kind) || '');
    const state = String((avail && avail.state) || 'unknown');
    const errText = clipText((avail && (avail.lastError || avail.reason)) || '', 300);
    const detail = clipText((avail && avail.detail) || '', 120);
    const where = '应用页面 → 外部工具 → 桌面操作';
    if (avail?.worker && kind === DESKTOP_AVAILABILITY.STARTING) {
        return '内置 Go 执行器正在连接，请稍后重试。';
    }
    if (avail?.worker && kind === DESKTOP_AVAILABILITY.FAILED) {
        return 'Go 执行器当前不可用。' + (errText || detail) + ' 请核对上次操作结果后到 ' + where + ' 点「重启执行器」，不要重复发送动作。';
    }
    if (kind === DESKTOP_AVAILABILITY.NOT_INSTALLED) {
        return '桌面控制尚未配置。请用户在 ' + where
            + ' 核对工具后打开「启用桌面控制」开关。默认使用内置 Go，Python 首次安装需要下载依赖。';
    }
    if (kind === DESKTOP_AVAILABILITY.DISABLED) {
        return '桌面控制已安装，但当前不会启动（' + (detail || '未启用') + '）。请用户在 ' + where
            + ' 打开「启用桌面控制」开关，并确认工具列表里至少保留一个勾选；改完后再申请。不要重新安装。';
    }
    if (kind === DESKTOP_AVAILABILITY.STARTING) {
        return '桌面控制已安装，但 server 正在连接（state=' + state + '）。首次启动要下载 Python 3.14 与依赖，'
            + '可能要几分钟：请稍后重新申请。若长时间停在这个状态，让用户到 ' + where
            + ' 看安装进度，确认 uv 是否就位。';
    }
    return '桌面控制已安装，但 server 启动失败：state=' + state + '、已注册工具数=' + (Number(avail && avail.toolCount) || 0)
        + '。失败原因：' + (errText || detail || '（MCP 侧未回传原因，见应用日志的 MCP 启动横幅）')
        + '。这是启动失败、不是未安装——不要重复安装，也不要再让用户去找安装入口；请用户到 ' + where
        + ' 把「启用桌面控制」开关关掉再打开，让 server 重新拉起并重试安装依赖；若仍失败，把上面的失败原因贴出来排查。';
}

// desktopAvailabilitySummary：权限面板 / 菜单里的一行短文案（不含冗长指引）。
export function desktopAvailabilitySummary(avail?: any) {
    const kind = String((avail && avail.kind) || '');
    const state = String((avail && avail.state) || 'unknown');
    if (avail?.worker && kind === DESKTOP_AVAILABILITY.FAILED) return 'Go 执行器不可用，请在外部工具 → 桌面操作中检查并重启';
    if (kind === DESKTOP_AVAILABILITY.NOT_INSTALLED) {
        return '未安装：先到 应用页面 → 外部工具 → 桌面控制 打开开关';
    }
    if (kind === DESKTOP_AVAILABILITY.DISABLED) {
        return '已安装但未启用（' + (clipText(avail && avail.detail, 60) || '开关关闭') + '）：点此去 外部工具 打开';
    }
    if (kind === DESKTOP_AVAILABILITY.STARTING) {
        return '已安装，server 正在启动（state=' + state + '）：稍等再开';
    }
    if (kind === DESKTOP_AVAILABILITY.FAILED) {
        return '已安装但启动失败（state=' + state + '）：到 外部工具 → 桌面控制 关掉开关再打开重试';
    }
    return '';
}

export function controlModeActionOf(input?: any) {
    const raw = String((input && input.action) || '').trim().toLowerCase();
    if (raw === 'exit' || raw === 'leave' || raw === 'stop' || raw === 'off' || raw === '退出') return 'exit';
    if (raw === 'status' || raw === 'state' || raw === '状态') return 'status';
    if (raw === 'enter' || raw === 'start' || raw === 'on' || raw === '进入') return 'enter';
    return '';
}

/**
 * createAIDesktopControl 的依赖（由模块内实际用法反推，值类型暂标 any）。
 *
 * 依赖倒置第 1 步：先让 deps-shape 守卫能看见这个工厂，再做契约收口。
 */
export type AIDesktopControlDeps = {
    mcpToolDefs: (...args: any[]) => any;
    onControlChange: (...args: any[]) => any;
};

export function createAIDesktopControl(ctx?: AIDesktopControlDeps) {
    // ctx: mcpToolDefs（快照 defs 读口）· onControlChange（进入/退出后通知面板重绘跑马灯与胶囊）
    const mcpToolDefs = () => ((ctx && typeof ctx.mcpToolDefs === 'function') ? ctx.mcpToolDefs() : []);
    const onControlChange = (session?: any) => {
        try { ctx?.onControlChange?.(session); }
        catch (error) { console.warn('桌面控制状态刷新失败', error); }
    };

    // 控制模式只存内存：sessionId -> {since, reason}。重启即清空（安全默认）。
    const live = new Map();

    // 快照里属于桌面 server 的工具定义（受 MCP 勾选影响：未勾选的不在快照里）。
    function desktopDefs() {
        return mcpToolDefs().filter(isDesktopToolDef);
    }

    // 桌面能力是否「已安装可用」：外部工具页开关的可用性判定（false = 禁用态）。
    function installedCount() {
        return desktopDefs().length;
    }

    // 会话级启用（session.desktopEnabled 由面板读写，这里只做判定）。
    function enabledOn(session?: any) {
        return !!(session && session.desktopEnabled === true);
    }

    function activeOn(session?: any) {
        return !!(session && session.id && live.has(session.id));
    }

    function activeInfo(session?: any) {
        if (!session || !session.id) return null;
        const entry = live.get(session.id);
        return entry ? {since: entry.since, reason: entry.reason} : null;
    }

    // 进入控制模式：三道前置（会话启用 / 桌面 server 有工具）任一不满足就返回结构化原因，
    // 由执行层翻译成人话。**不审批**——授权已在启用那一步过过审批卡，这里只是声明。
    function enter(session?: any, reason?: any, group?: string, goWorker = false) {
        if (!session || !session.id) return {ok: false, reason: 'no-session'};
        if (!enabledOn(session)) return {ok: false, reason: 'not-enabled'};
        if (!installedCount()) return {ok: false, reason: 'not-installed', tools: []};
        const already = live.has(session.id);
        if (!already && live.size) return {ok: false, reason: 'desktop-busy'};
        if (!already) {
            live.set(session.id, {since: Date.now(), reason: String(reason || '').trim()});
            onControlChange(session);
        }
        const entry = live.get(session.id);
        if (group && ['core','web','vision','forms','all'].includes(group)) entry.group = group;
        if (goWorker) {
            entry.owner ??= 'go:' + crypto.randomUUID();
            const profile = desktopTaskProfile(reason || entry.reason, session.messages);
            if (entry.profile?.web !== profile.web) entry.coach = createDesktopCoach(profile.web);
            entry.profile = profile;
        } else {
            delete entry.profile;
            delete entry.coach;
        }
        return {ok: true, already, owner: entry.owner, tools: defsForSession(session).map((def?: any) => def.name)};
    }

    // 只为已成功进入的控制轮次续期。挂起的 RPC 不叠发，迟到的响应不影响下一轮。
    function watch(id: string, owner: string, heartbeat: (owner: string) => Promise<boolean>,
                   valid: () => boolean, release: () => void) {
        const entry = live.get(id);
        if (!entry || entry.owner !== owner || entry.timer != null) return;
        let pending = false;
        let confirmed = Date.now();
        entry.timer = setInterval(async () => {
            if (live.get(id) !== entry) return;
            if (!valid() || Date.now() - confirmed >= 60000) return release();
            if (pending) return;
            pending = true;
            try {
                const ok = await heartbeat(owner);
                if (live.get(id) !== entry) return;
                if (!ok) return release();
                confirmed = Date.now();
            } catch (error) {
                console.warn('桌面控制续期失败，将在有效期内重试', error);
            } finally {
                pending = false;
            }
        }, 10000);
    }

    // 退出控制模式：幂等、不审批（用户明确要求 AI 可主动退出）。
    function exit(session?: any) {
        if (!session || !session.id) return {ok: false, reason: 'no-session'};
        const entry = live.get(session.id);
        if (entry?.timer != null) clearInterval(entry.timer);
        const had = live.delete(session.id);
        if (had) onControlChange(session);
        return {ok: true, wasActive: had, owner: entry?.owner};
    }

    // 会话关闭 / 归档 / 删除时收尾（面板调用）：控制模式不允许留在无人查看的会话上。
    function clearSession(sessionId?: any) {
        if (sessionId) exit({id: String(sessionId)});
    }

    // toolsForScope 注入口：只有「会话启用 + 正在控制模式 + 写权限档非计划模式」才注入
    // 白名单桌面工具（档位/计划模式判定在 toolsForScope 侧，这里只回答会话态）。
    function defsForSession(session?: any) {
        if (!activeOn(session)) return [];
        const all = desktopDefs();
        const group = live.get(session.id)?.group;
        if (!group || group === 'all') return all;
        const extra: Record<string,string[]> = {
            core: [], web: ['Scrape','AppRead','Screenshot','Scroll','Shortcut'],
            vision: ['Screenshot','Snapshot','Move','Scroll','DisplayInventory'],
            forms: ['MultiEdit','MultiSelect','Shortcut','Snapshot'],
        };
        const selected = new Set(['Observe','Act','Verify','Find','Type','Click','App','Batch','WaitFor','ControlStatus',...extra[group]]);
        const subset = all.filter((d: any) => selected.has(String(d.name).slice('mcp__windows__'.length)));
        return subset.length ? subset : all;
    }

    function guideFor(session: any, names: string[]) {
        const profile = live.get(session?.id)?.profile;
        return enabledOn(session) && profile && names.length ? desktopGuidance(profile, names) : '';
    }

    function coachFor(session: any) {
        const coach = live.get(session?.id)?.coach;
        if (!coach) return;
        return (name: string, input: unknown, result: {text: string; isError: boolean}, image: string) => {
            if (!enabledOn(session) || live.get(session.id)?.coach !== coach) return '';
            return coach(name, input, result, image, defsForSession(session).map((d: any) => d.name));
        };
    }

    return {
        installedCount,
        guideFor,
        coachFor,
        enabledOn,
        activeOn,
        activeInfo,
        watch,
        ownerFor: (session: any) => live.get(session?.id)?.owner,
        enter,
        exit,
        clearSession,
        defsForSession,
        // 只读快照副本（诊断 / 设置页显示用）
        snapshot: () => ({installed: installedCount(), sessions: [...live.keys()]}),
    };
}
