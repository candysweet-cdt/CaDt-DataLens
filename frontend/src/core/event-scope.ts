// event-scope.js：多窗口事件范围表（唯一分类来源）。
// 与 docs/finished-plans/wails-v3-event-filtering.md §3 对齐；新增订阅必须先登记这里。
//
// scope:
//   app       全局状态，所有窗口都应处理（消费者自行去重）
//   window    控制命令，只给目标窗口（sender === 本窗口名）
//   workspace 按 payload.root 匹配本窗口工作区
//   resource  按 kind/key 匹配本窗口注册的资源监听
//   owned     ID 归属，按本窗口注册表判定
//   session   会话级，由 AI 面板按 sessionId 判定

export const EVENT_SCOPES = Object.freeze({
    // AI 流式（面板按 sessionId 自行判定；P2 可收紧为 session 谓词）
    'ai-chunk': 'session',
    'ai-think': 'session',
    'ai-toolcall': 'session',
    'ai-done': 'session',
    'ai-error': 'session',
    'ai-retry': 'session',
    'ai-param-adjust': 'session',
    'ai-queue': 'session',

    // 全局状态
    'sched-fire': 'app',
    'schedules-changed': 'app',
    'mcp-tools-changed': 'app',
    'mcp-status-changed': 'app',
    // AI 配置变更广播（跨窗口同步）：写盘成功后只发事件名，接收方各自读盘对齐内存与 CAS 基线。
    'ai-config-changed': 'app',
    // 设置变更广播（多窗口）：任一窗口改设置后发全量快照，其他窗口原地合并内存副本并重绘。
    // app 级不按 sender 过滤——发出的窗口自己也收，接收方按值比较，无变化即跳过（幂等）。
    'settings-changed': 'app',
    'settings-window-closed': 'app',
    // 「关闭工作区」隐藏集合变更（全局）：payload 为归一后的 workspace key 数组。
    // 所有窗口都更新自己的隐藏集合并刷新会话列表；发送方自己也收，按值比较幂等。
    'workspace-hidden-changed': 'app',
    // 桌面控制状态广播：payload {sessionId, enabled}——别的窗口改了同一会话的启用状态时，
    // 收到的一方刷新胶囊 / 权限面板显示（会话级授权，不再有单飞抢占语义）
    'desktop-grant-changed': 'app',
    'ai-timer-fired': 'app',
    'ai-timer-stopped': 'app',
    // 终端独立窗口关闭：payload.target 指定由哪个主窗口把会话接回去
    'term-popout-closed': 'app',
    // --quit 优雅退出（外部重建脚本）：每个窗口结算自己的 AI 回合后按轮次 ack
    'app-graceful-quit': 'app',
    // 最终确认超时/交接失败取消本轮：只解冻匹配轮次的窗口，不关窗、不抢焦点
    'app-graceful-quit-canceled': 'app',
    // 版本更新下载进度（Go 侧 internal/update 的 UpdateProgressEvent）：全局事件——
    // 所有窗口的更新面板都该看到同一份进度，别在多窗口下各说一套
    'app-update-progress': 'app',
    // 插件安装 / 更新进度（Go 侧 internal/plugins 的 plugin-install-progress）：全局事件——
    // 下载是 app 级事实，多窗口各画一条自己的进度没有意义，也不该按 sender 过滤
    'plugin-install-progress': 'app',
    // 屏幕截图：Go 把冻结帧的元数据（目标窗口名 + 帧 token）投给遮罩页，每块显示器一扇。
    // 帧字节走资产路由不进事件；记 app 档是因为只读窗口套件的事件桥不按 sender 过滤，
    // 页面按载荷里的 target 自校验、只认发给自己的那一条。
    'capture-frame': 'app',
    // 屏幕截图：全局只允许一个选区（先起手屏锁定）。Go 在持有权变化时广播 {sessionId, owner}，
    // 其余遮罩页据此转被动（整屏压暗、不再起选区 / 标注）；owner 为空表示无人持有。
    'capture-owner': 'app',
    // 全局快捷键配置变更（Go 侧 internal/hotkeys 的 OnChange）：payload 是最新 View；
    // 所有窗口的设置页收到后直接重绘该卡片，保持多窗口看到同一份绑定与注册状态。
    'global-hotkeys-changed': 'app',

    // 工作区 / 资源
    'workspace-changed': 'workspace',
    // 编排：派发 / 状态变化 / 统一停止 / 仲裁事件 / 交接 / 审计，按 payload.root 归属。
    // 消费端统一 onApp 收后自行路由：普通窗口只收当前根；多工作区 harness 跨根全收
    // （派发靠 ClaimBatch 互斥，仲裁/停止按 payload 里的工作区更新对应看板）。
    'orchestration-dispatch': 'workspace',
    'orchestration-changed': 'workspace',
    'orchestration-stop': 'workspace',
    'orchestration-arbiter-event': 'workspace',
    'orchestration-arbiter-handoff': 'workspace',
    'orchestration-audit': 'workspace',
    // git 仓库根监听（Go internal/watch/gitroot.go）：工作区是仓库子目录时，窗口自己的
    // workspace-changed 看不到仓库根上的提交 / 切分支。payload.root = 仓库根，消费端（只有
    // bridge/views/bridge-git.ts）onApp 收后按 root 自行路由。独立事件名是为了不往
    // workspace-changed 里灌第二路——破坏防护按它计数，会重复。
    'git-changed': 'workspace',
    // 注意：resource-changed 目前实际以 onApp 全窗广播消费（watch.Emit 未带 sender，
    // onResource 的 owns 谓词通道已建未接）——消费端有 kind/租约幂等兜底。改接线前
    // 先给 Go 侧 watch 事件带上归属，不要只动这张表。
    'resource-changed': 'resource',

    // 窗口控制命令
    'confirm-close': 'window',
    'memo-close-review': 'window',
    'memo-workspace-changed': 'window',
    'memo-close-abort': 'window',
    'close-choice': 'window',
    'app-quit-request': 'window',
    'app-open-terminal': 'window',
    // 文件拖放：Go 侧收下 v3 drop 后转成窗口事件（window_factory.go），按窗口消费
    'app-file-drop': 'window',
    'open-targets': 'window',
    'light-editor-drop': 'window',
    'light-editor-goto': 'window',
    'light-window-action': 'window',
    'light-close-request': 'window',
    'light-close-cancel': 'window',
    'settings-window-navigate': 'window',
    'settings-save-review': 'window',
    'settings-save-abort': 'window',
    'settings-owner-page': 'window',
    'settings-owner-action': 'window',
    'settings-owner-action-invalidated': 'window',
    'settings-owner-action-blocked': 'window',
    'settings-directory-open': 'window',
    'settings-directory-hidden': 'window',
    'app-open-memo': 'window',
    'app-open-ai-session': 'window',
    'ai-notify-activate': 'window',
    // 屏幕截图 → 主窗口：Go 把一张截图交给主窗口（发给 AI 输入区 / 以图片标签页打开）。
    // 定向投给主窗口；载荷是 {token, name, url, width, height}，图字节走 /__capture/ 路由不进事件。
    'capture-to-ai': 'window',
    'capture-open-image': 'window',

    // ID 归属（流式；P1 注册为 onApp，消费者已按 id 过滤；P2 收紧为 onOwned）
    'term-out': 'owned',
    'term-exit': 'owned',
    'cmd-out': 'owned',
    'cmd-exit': 'owned',
    'run-out': 'owned',
    'run-exit': 'owned',
    'browser-nav': 'owned',
    'browser-pick': 'owned',
    'browser-title': 'owned',
    'browser-error': 'owned',
    'browser-closed': 'owned',
    'reading-search-progress': 'owned',
});

// scopeOf 返回事件分类，未登记的事件按 app 处理（桥会记一条调试日志提醒登记）。
/**
 * @param {string} name
 * @returns {string}
 */
export function scopeOf(name: string): string {
    return  (EVENT_SCOPES as (Record<string, string>))[name] || 'app';
}

// pathKey 把路径归一成可比较的小写 key（分隔符统一、去尾斜杠）。
/** @param {string|null|undefined} p */
export function pathKey(p: string | null | undefined) {
    return String(p == null ? '' : p)
        .replace(/\\/g, '/')
        .replace(/\/+$/, '')
        .toLowerCase();
}

// acceptWorkspace 判断事件载荷是否属于本窗口工作区。
/**
 * @param {{root?: string}|null|undefined} payload
 * @param {string|null|undefined} workspace
 */
export function acceptWorkspace(payload: { root?: string; } | null | undefined, workspace: string | null | undefined) {
    const root = payload && payload.root;
    if (!root || !workspace) return false;
    return pathKey(root) === pathKey(workspace);
}
