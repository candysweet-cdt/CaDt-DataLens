// tools-functions-factory.ts：tools 域的**函数体**工厂（B16 自 ai-panel.js / tools-factory 迁入）。
//
// 拆分动机：compose/tools-factory.ts 在 B11 后已 1,179 行，再塞长尾函数会逼近 AGENTS.md 的
// 行数红线。两块天然可分——tools-factory 留「接线」（toolRegistry bundles 装配、各模块装配），
// 本文件留「实现」（读授权链 / MCP 配置动作一族 + tools 域长尾小函数）。
//
// 工厂之间零 import（compose-boundary ①）：tools-factory 不能 import 本文件，所以成品
// （resolveReadPathWithApproval / runMcpConfigAction / 外部模式判定 / 联网闸 / 扫描根 /
// 桌面闸 / agent 分发……）由 ai-panel.js 先经 createToolsFunctionsDomain 构造，
// 再作为 `functions` 端口传入 createToolsDomain。
//
// 红线不变：
//   ① 函数体逐字搬迁——判定顺序即策略（appDataAccessVerdict 档位裁决先于 inScope 提前返回、
//      appdata 敏感路径点名不算授权等），一行没改；
//   ② 宿主状态（externalToolsConfig / desktopAvail / activity 等 let）只经 getter 读写，
//      不在本文件存副本（compose-boundary ③）；
//   ③ 安全路径的搬迁有行为测试兜底：读授权链 test/ai/security/ai-read-approval.test.ts
//      （B11 起），桌面输入闸与联网闸 test/ai/tools/ai-tools-guards.test.ts（本批新增）。
import {workspaceDataRelativePath} from '../../core/workspace/workspace-profile-path.ts';
import {
    appDataAccessVerdict,
    isArtifactPath,
    normalizeReadRoot,
    normalizeReadRoots,
    readRootCoversAny,
    userNamedPath,
} from '../security/ai-read-roots.ts';
import {decidePermission, writeRuleSubject, webRuleSubject} from '../security/ai-permissions.ts';
import {matchCommandRule} from '../security/ai-command-rules.ts';
import {readRootDirOf} from '../panel/pure-imports.ts';
import {normalizePath as aiNormalizePath} from '../session/ai-session-scope.ts';
import {mcpConfigView, mcpServerCommandPreview, mergeMcpServerConfig, planMcpServerDelete} from '../tools/ai-mcp-config.ts';
import {PRESET_CATALOG_URL_DEFAULT, effectiveExternalMode, externalSlotBackends} from '../tools/ai-external-tools.ts';
import {DESKTOP_MCP_SERVER, DESKTOP_AVAILABILITY} from '../tools/ai-desktop-control.ts';
import {aiTextOf} from '../core/ai-constants.ts';
import {createLightWindowDomain} from '../tools/ai-light-windows.ts';

// ── 工作区外读授权链（B11 自 ai-panel.js 迁入，B16 自 tools-factory 移到本文件）────────
//
// 判定层（appDataAccessVerdict / decidePermission / userNamedPath / readRootCoversAny）
// 是安全模块的单一来源，直接 import；宿主闭包能力（路径解析 / 已批准读根 / 审批登记 /
// 审计）走端口。行为测试：frontend/test/ai/security/ai-read-approval.test.ts。
export type ReadApprovalPorts = {
    currentScopeOf: (session: any) => any;
    sessionById: (id: any) => any;
    /** 工作区作用域路径解析（越界抛 {outOfWorkspace:true, absPath}）。 */
    aiResolveScopePath: (value: any, session: any, purpose?: any) => string;
    /** 应用数据根（宿主缓存的 Promise，见 ai-panel.js 的 getAIAppDir）。 */
    getAIAppDir: () => Promise<string>;
    /** 确认会话工作区自己的数据目录（.cadt）。外置模式下它在工作区范围之外，
     * 但它是工作区的私有存储：按工作区范围对待，不走应用数据敏感性闸。 */
    ensureWorkspaceDataRoot?: (session: any) => Promise<string>;
    /** config.approvedReadRoots 的活引用（审批卡「总是」记住的读根）。 */
    approvedReadRoots: () => any;
    /** 审批卡登记（宿主 pending 链路的唯一入口）。 */
    registerPendingApproval: (...args: any[]) => any;
    ensureProjectRules: (...args: any[]) => any;
    logPermission: (...args: any[]) => void;
};

/** 读授权链成品。故意放宽为 rest 形态：bundle 接线一律 `(...args)` 展开透传
 * （deps-contract 第二层守卫的硬规则），固定参数签名会让展开调用报 TS2556。 */
export type ReadApprovalResolver = {
    resolveReadPathWithApproval: (...args: any[]) => Promise<any>;
};

export function createReadApprovalResolver(ports: ReadApprovalPorts): ReadApprovalResolver {
    const {currentScopeOf, sessionById, aiResolveScopePath, getAIAppDir, approvedReadRoots,
        registerPendingApproval, ensureProjectRules, logPermission, ensureWorkspaceDataRoot} = ports;

    function readRootsOf(session: any) {
        return normalizeReadRoots(session && session.readRoots);
    }

    // 工作区外读取的授权链（各读类工具共用）。按「谁想读」分流：
    // ⓪ 应用数据目录按档位分流（appDataAccessVerdict，作者裁定）：full 放行
    //    （命令通道本就能读，硬拒只是纸面约束）；read 硬拒（只读档没有命令通道，这是唯一
    //    防线，连审批卡都不给）；edit/auto 强制弹审批卡交用户审核（auto 本会静默放行，
    //    这里拦下转成 ask）。产物/沙盒子树不敏感，照常走。
    // ① 用户点名（含子代理回查父会话）直接读——审批只区分「谁想读」；
    // ② 已批准读根（会话 readRoots / config.approvedReadRoots / 项目规则 Read(...)）直接读；
    // ③ auto 档直接读（契约即非风险自主执行，命令通道本就绕行）；read/edit 档弹审批卡；
    // ④ 子代理永不弹卡（接管卡按 currentSession 匹配，子会话不可达会永久悬挂），指引报回主代理。
    // 留痕口径：点名/已批准的例行读不记审计，只记「模型起意」的放行（auto / 项目规则）与全部拒绝。
    // opts.scanRoot：扫描类工具（search_text / glob）的目录起点——多挡一层「起点包含应用数据目录」，
    // 且审批「记住」的粒度是目录本身（单文件读取记父目录）。
    async function resolveReadPathWithApproval(ctx: any, toolName: string, inputPath: any, opts?: any) {
        const session = ctx && ctx.session;
        const scope = currentScopeOf(session);
        // 先确认工作区自己的数据目录：.cadt/... 的读路径按已确认的数据根解析，
        // 且该目录按工作区范围对待（外置模式它在应用数据目录内，但不是「应用数据目录」）。
        const ownDataRoot = ensureWorkspaceDataRoot ? await ensureWorkspaceDataRoot(session) : '';
        let abs = '';
        let inScope = false;
        try {
            // 目录类工具（list_dir / 扫描起点）允许指向源文件夹根本身；文件类工具不允许。
            const purpose = (opts && opts.scanRoot) || toolName === 'list_dir' ? 'directory' : 'file';
            abs = aiResolveScopePath(inputPath, session, purpose);
            inScope = true;
        } catch (e) {
            const err = e as any;
            if (!err || !err.outOfWorkspace) throw e;
            abs = err.absPath;
        }
        const appDir = await getAIAppDir();
        if (opts?.lightWindow && !appDir && scope !== 'full') return {ok: false};
        // 应用数据目录档位裁决必须先于「在范围内」提前返回：full 档下 appdata 路径
        // inScope=true，read 档下若工作区恰好是 appdata 的祖先也会 inScope=true，漏了顺序就绕开。
        const inOwnData = !!ownDataRoot && !!workspaceDataRelativePath(abs, ownDataRoot);
        const verdict = inOwnData
            ? {verdict: 'pass', reason: null}
            : appDataAccessVerdict(scope, abs, appDir, 'read', opts);
        if (verdict.verdict === 'deny') return {ok: false, message: verdict.reason};
        // 产物子树是宿主给模型自己落盘的区域（appdata/ai-artifacts）：读它不需要
        // 工作区授权——路径天然在工作区外，走审批只会打断「读回上下文指针」这件事。
        if (verdict.verdict === 'pass' && isArtifactPath(abs, appDir)) return {ok: true, path: abs};
        if (verdict.verdict === 'pass' && inScope) return {ok: true, path: abs};
        // 走到这里：verdict=ask（appdata 敏感路径，edit/auto 档），或普通工作区外路径。
        const isAppDataAsk = verdict.verdict === 'ask';
        const parent = session && session.parentSessionId ? sessionById(session.parentSessionId) : null;
        const named = userNamedPath(session, abs) || (parent ? userNamedPath(parent, abs) : false);
        const covered = readRootCoversAny(readRootsOf(session), abs) ||
            (parent ? readRootCoversAny(readRootsOf(parent), abs) : false) ||
            readRootCoversAny(approvedReadRoots(), abs);
        let decision = decidePermission({
            scope,
            kind: 'read',
            rules: await ensureProjectRules(false, session),
            subject: writeRuleSubject(abs),
            // appdata 敏感路径：文本点名（named）不算授权——模型复述路径就能绕过审批卡；
            // 只认用户通过审批卡记住的读根 / 项目 allow 规则（covered），那是真正审核过的。
            sessionAllow: isAppDataAsk ? covered : (named || covered),
        });
        // appdata 敏感路径：auto 档的静默放行（source=auto）强制转 ask，交用户审核。
        // session（已记住读根）/ project（显式 allow 规则）的放行予以保留，尊重用户显式授权。
        if (isAppDataAsk && decision.decision === 'allow' && decision.source === 'auto') {
            decision = {decision: 'ask', source: 'appdata', rule: ''};
        }
        // 持有窗号不代表有权读路径。查询、摘要与动作前复核遇到需审批的文件直接跳过，
        // 不弹卡、也不把路径写入模型可见的错误或审计。开放目标路径仍走原审批链。
        if (opts?.metadataOnly) return decision.decision === 'allow' ? {ok: true, path: abs} : {ok: false};
        if (decision.decision === 'deny') {
            logPermission('read', abs, 'deny', decision.source, decision.rule);
            return {ok: false, message: '项目权限规则禁止读取该路径（' + decision.rule + '）。'};
        }
        if (decision.decision === 'allow') {
            if (!named && !covered) logPermission('read', abs, 'allow', decision.source, decision.rule);
            return {ok: true, path: abs};
        }
        if (session && session.parentSessionId) {
            return {ok: false, message: '该路径在工作区外且未获授权（权限档 ' + scope +
                '）。子代理不弹审批卡：请通过 agent_send 向主代理说明需要读取的目录，' +
                '由主代理发起授权；获准后重试本读取。'};
        }
        const answer = await requestReadApproval(ctx, toolName, abs, opts,
            isAppDataAsk ? (verdict.reason || '') : '');
        if (!answer || !answer.approved) {
            return {ok: false, message: '用户未授权读取工作区外路径：' + abs +
                '。不要重复尝试该路径；如确有必要，向用户说明需要读取该目录并等待其授权。'};
        }
        return {ok: true, path: abs};
    }

    function requestReadApproval(ctx: any, toolName: string, abs: string, opts: any, sensitiveHint: string) {
        const session = ctx && ctx.session;
        const toolMessage = ctx && ctx.toolMessage;
        if (!session || !toolMessage) return Promise.resolve({approved: false});
        const approval = {
            state: 'pending',
            kind: 'read',
            tool: toolName || 'read_file',
            path: abs,
            relPath: abs,
            // 扫描类工具的授权对象就是目录本身，记住它；单文件读取记住父目录。
            // 应用数据目录敏感卡例外：rootDir 设为文件自身——父目录就是 appdata 根，
            // 若按父目录记住，一次单文件批准会把整个 appdata 子树（含所有密钥/会话）放行。
            rootDir: sensitiveHint ? normalizeReadRoot(abs)
                : (opts && opts.scanRoot ? normalizeReadRoot(abs) : readRootDirOf(abs)),
            isDir: !!(opts && opts.scanRoot),
            remember: '',
            // 应用数据目录审批卡带敏感提示，让用户看清批准的是密钥/会话数据目录
            ...(sensitiveHint ? {sensitiveHint} : {}),
        };
        // scanRoot 只是「授权粒度记目录本身」；动词按工具名取——递归 list_dir 也走 scanRoot，
        // 但它不是搜索（此前会误弹「想搜索工作区外…」）
        const verb = toolName === 'list_dir' ? '列目录' : (opts && opts.scanRoot ? '搜索' : '读取');
        const hint = sensitiveHint ? '（' + sensitiveHint + '）' : '工作区外';
        return registerPendingApproval(session, toolMessage, approval,
            (session.title || '会话') + ' · 想' + verb + hint + ' ' + abs + '，需要你确认');
    }

    return {resolveReadPathWithApproval};
}

// ── MCP 配置动作分发（B11 自 ai-panel.js 迁入，B16 自 tools-factory 移到本文件）────────
//
// app_control 的 MCP 代配动作（MCP_CONFIG_ACTIONS，常量留在 ai-panel.js——
// ai-app-actions 三方对账按主文件源码取它，经 values 端口传入 app-bundle）。
export type McpConfigRunnerPorts = {
    backend: any;
    flash: (text: string, error?: boolean) => void;
    /** mcp 客户端模块（构造早于本工厂，ai-panel.js 侧先建）：getter 保活。 */
    mcp: () => any;
    /** MCP 设置页模块（原 `if (mcpSettingsMod)` 守卫语义保留：可能为 null）。 */
    mcpSettings: () => any;
    /** externalToolsConfig 是宿主 let 状态（用户改绑定立刻生效）：getter，不拍快照。 */
    externalToolsConfig: () => any;
    requestCommandApproval: (...args: any[]) => any;
};

/** MCP 配置动作成品（rest 形态理由同 ReadApprovalResolver：展开透传接线）。 */
export type McpConfigRunner = {
    runMcpConfigAction: (...args: any[]) => Promise<any>;
};

export function createMcpConfigRunner(ports: McpConfigRunnerPorts): McpConfigRunner {
    const {backend, flash, mcp, mcpSettings, externalToolsConfig, requestCommandApproval} = ports;

    // ---- MCP 配置桥（app_control：get_mcp_servers / set_mcp_server / delete_mcp_server）----
    // 与生图条目同构，但边界更严：env 键可由 AI 登记（值留空）、env 值不可写、
    // enabledTools 永远由用户勾选；新增/修改/删除每次都要用户确认本机命令。
    async function runMcpConfigAction(action: string, params: any, ctx: any) {
        // v3 改名（§九）：旧名保留为静默别名（历史会话 / 记忆里的调用仍能命中）。
        const renamed: Record<string, string> = {
            get_external_tools: 'get_mcp_servers',
            set_external_source: 'set_mcp_server',
            delete_external_source: 'delete_mcp_server',
        };
        action = renamed[action] || action;

        // 内置桌面执行器（Go Worker）：状态只读随时可查；开启 / 停止 / 重启需要本会话已启用
        // 桌面控制（session.desktopEnabled），与 windows_control_mode 的权限口径一致。
        if (action === 'desktop_worker') {
            const raw = aiTextOf(params && params.action).trim();
            const key = raw.toLowerCase();
            const ops: Record<string, string> = {
                '': 'status', status: 'status', state: 'status', info: 'status', '状态': 'status', '查看': 'status',
                start: 'start', on: 'start', enable: 'start', begin: 'start', '开启': 'start', '启动': 'start', '打开': 'start',
                stop: 'stop', off: 'stop', disable: 'stop', halt: 'stop', '停止': 'stop', '关闭': 'stop',
                restart: 'restart', reload: 'restart', reset: 'restart', '重启': 'restart',
            };
            const op = ops[key];
            if (!op) throw new Error('desktop_worker 的 action 必须是 status / start / stop / restart（状态 / 开启 / 停止 / 重启）');
            if (op !== 'status') {
                const session = ctx && ctx.session;
                if (!session) throw new Error('desktop_worker 缺少会话上下文');
                if (session.desktopEnabled !== true) {
                    throw new Error('本会话尚未启用桌面控制：请先调用 app_control 的 request_desktop_control 向用户申请（批准后本会话才能操控桌面执行器）；状态查询用 desktop_worker {action:"status"} 不需要授权。');
                }
                if (session.planMode === true) throw new Error('计划模式不操控桌面执行器；退出计划模式后再操作');
            }
            if (typeof backend.MCPDesktopWorker !== 'function') {
                throw new Error('当前后端版本不支持桌面执行器控制（请重新构建或更新应用）');
            }
            const info: any = await backend.MCPDesktopWorker(op);
            // 忽略原因：刷新 MCP 快照是尽力而为，Go 侧事件也会推送最新状态。
            Promise.resolve(mcp().refresh()).catch(() => {});
            mcpSettings()?.renderAll();
            const notes: Record<string, string> = {
                status: '桌面执行器状态已读取。',
                start: '已开启桌面执行器：停止/失败标记已清除并重新发布桌面工具，未运行时会按需启动 Worker。若控制模式之前已被回收，请重新调用 windows_control_mode(action=enter)。',
                stop: '已停止桌面执行器：控制会话已结束、Worker 进程已终止（工具与配置保留，可再次开启或进入控制模式）。',
                restart: '已重启桌面执行器：旧进程已终止、停止/失败标记已清除、桌面工具已重新发布。请重新调用 windows_control_mode(action=enter) 建立控制会话，并先重新观察界面；不要重放未确认的动作。',
            };
            return Object.assign({}, info, {note: notes[op]});
        }

        // 能力槽 / 预设 / 桥配置：v3 新增的管理面（数据动作，不新增 AI 工具）。
        if (action === 'set_capability_backends') {
            const capability = aiTextOf(params && params.capability).trim();
            const slotNames = ['search', 'fetch', 'ocr', 'asr', 'translate', 'tts', 'image', 'video'];
            if (!slotNames.includes(capability)) throw new Error('未知能力槽：' + capability);
            const backends = Array.isArray(params && params.backends) ? params.backends : [];
            const autoFallback = params && params.autoFallback === true;
            const targets = backends.map((item: any) => item && item.builtin ? '内置 ' + item.builtin : String(item && item.source) + '/' + String(item && item.tool));
            const session = ctx && ctx.session;
            if (!session || !ctx.toolMessage) throw new Error('能力配置缺少会话上下文');
            const answer = await requestCommandApproval(session, ctx.toolMessage, {
                command: '修改能力「' + capability + '」的后端列表：' + (targets.join(' → ') || '（空 = 关闭）') +
                    (autoFallback ? '\n失败会自动切换到下一个后端（可能重复计费）' : '') +
                    (backends.some((item: any) => item && item.source) ? '\n该能力将以全档暴露给模型（含只读档与计划模式）' : ''),
                cwd: '能力后端',
                tool: 'set_capability_backends',
            });
            if (!answer.approved) return answer.cancelled ? '用户已停止生成，未修改能力配置。' : '用户未允许修改能力配置。';
            if (typeof backend.ToolsConfigPatchV2 !== 'function') throw new Error('当前版本不支持能力配置');
            const result = await backend.ToolsConfigPatchV2(JSON.stringify({
                capabilities: {[capability]: {autoFallback, backends}},
            }));
            flash('AI 已更新能力「' + capability + '」的后端列表');
            // 忽略原因：MCP 刷新失败由连接状态行体现
            Promise.resolve(mcp().refresh()).catch(() => {});
            return result;
        }
        if (action === 'add_external_preset') {
            const preset = aiTextOf(params && params.preset).trim();
            if (!preset) throw new Error('add_external_preset 需要 preset');
            const session = ctx && ctx.session;
            if (!session || !ctx.toolMessage) throw new Error('预设添加缺少会话上下文');
            const answer = await requestCommandApproval(session, ctx.toolMessage, {
                command: '添加外部工具预设「' + preset + '」：将写入桥配置、创建本地工具来源并绑定对应能力。' +
                    (params && params.apiKey ? '' : '\nAPI Key 未提供：稍后由用户在外部工具页填写。'),
                cwd: '外部工具预设',
                tool: 'add_external_preset',
            });
            if (!answer.approved) return answer.cancelled ? '用户已停止生成，未添加预设。' : '用户未允许添加预设。';
            if (typeof backend.ToolsConfigAddPreset !== 'function') throw new Error('当前版本不支持预设添加');
            const result = await backend.ToolsConfigAddPreset(preset, aiTextOf(params && params.apiKey), Array.isArray(params && params.slots) ? params.slots : []);
            flash('AI 已添加预设「' + preset + '」');
            // 忽略原因：MCP 刷新失败由连接状态行体现
            Promise.resolve(mcp().refresh()).catch(() => {});
            mcpSettings()?.renderAll();
            return result;
        }
        if (action === 'set_bridge_config') {
            const sourceID = aiTextOf(params && params.sourceId).trim();
            const content = typeof (params && params.content) === 'string' ? params.content : '';
            if (!sourceID) throw new Error('set_bridge_config 需要 sourceId');
            const session = ctx && ctx.session;
            if (!session || !ctx.toolMessage) throw new Error('桥配置缺少会话上下文');
            const answer = await requestCommandApproval(session, ctx.toolMessage, {
                command: '写入 HTTP 工具桥配置（来源 ' + sourceID + '）：请核对 baseUrl 与工具清单，数据将发往该地址。',
                cwd: 'HTTP 工具桥',
                tool: 'set_bridge_config',
            });
            if (!answer.approved) return answer.cancelled ? '用户已停止生成，桥配置未修改。' : '用户未允许修改桥配置。';
            if (typeof backend.ToolsConfigSaveBridge !== 'function') throw new Error('当前版本不支持桥配置保存');
            const result = await backend.ToolsConfigSaveBridge(sourceID, content);
            flash('AI 已保存桥配置（来源 ' + sourceID + '）');
            // 忽略原因：MCP 刷新失败由连接状态行体现
            Promise.resolve(mcp().refresh()).catch(() => {});
            mcpSettings()?.renderAll();
            return result;
        }

        // 全局选项（当前只有「每次结果条数」）：UI 有步进控件，AI 用这条改同一个值。
        if (action === 'set_external_options') {
            const session = ctx && ctx.session;
            if (!session || !ctx.toolMessage) throw new Error('外部工具选项缺少会话上下文');
            if (session.planMode === true) throw new Error('计划模式不修改外部工具配置；退出计划模式后再操作');
            const raw = params && (params.searchCount ?? params.search_count);
            if (raw == null || raw === '') throw new Error('set_external_options 需要 searchCount');
            const count = Math.round(Number(raw));
            if (!Number.isFinite(count) || count < 1 || count > 50) throw new Error('searchCount 必须是 1–50 的整数');
            const answer = await requestCommandApproval(session, ctx.toolMessage, {
                command: '把「网页搜索」每次结果条数改为 ' + count + ' 条（1–50）。',
                cwd: '外部工具选项',
                tool: 'set_external_options',
            });
            if (!answer.approved) return answer.cancelled ? '用户已停止生成，未修改搜索条数。' : '用户未允许修改搜索条数。';
            if (typeof backend.ToolsConfigPatchV2 !== 'function') throw new Error('当前版本不支持外部工具配置');
            await backend.ToolsConfigPatchV2(JSON.stringify({searchCount: count}));
            flash('AI 已把搜索条数改为 ' + count);
            Promise.resolve(mcp().refresh()).catch(() => {});
            mcpSettings()?.renderAll();
            return {searchCount: count};
        }
        // 平台预设目录：sync = 拉远端覆盖本地缓存；reset = 删缓存回内置。
        if (action === 'sync_preset_catalog') {
            const session = ctx && ctx.session;
            if (!session || !ctx.toolMessage) throw new Error('预设目录同步缺少会话上下文');
            if (session.planMode === true) throw new Error('计划模式不修改外部工具配置；退出计划模式后再操作');
            const mode = aiTextOf(params && params.mode).trim().toLowerCase() === 'reset' ? 'reset' : 'sync';
            const url = aiTextOf(params && params.url).trim() || PRESET_CATALOG_URL_DEFAULT;
            const answer = await requestCommandApproval(session, ctx.toolMessage, {
                command: mode === 'reset'
                    ? '删除本机缓存，平台预设目录回到随应用内置的那一份。'
                    : '从远端同步平台预设目录（会发起网络请求，并用远端条目覆盖同 id 的内置条目）：\n' + url,
                cwd: '平台预设目录',
                tool: 'sync_preset_catalog',
            });
            if (!answer.approved) {
                return answer.cancelled ? '用户已停止生成，未同步预设目录。' : '用户未允许同步预设目录。';
            }
            if (mode === 'reset') {
                if (typeof backend.ToolsPresetCatalogReset !== 'function') throw new Error('当前版本不支持预设目录复位');
                await backend.ToolsPresetCatalogReset();
                flash('AI 已把平台预设目录复位为内置版本');
                mcpSettings()?.renderAll();
                return {mode: 'reset'};
            }
            if (typeof backend.ToolsPresetCatalogSync !== 'function') throw new Error('当前版本不支持预设目录同步');
            await backend.ToolsPresetCatalogSync(url);
            // 同步完把合并结果读回来，让模型知道「现在有哪些平台、多少条」
            let summary: any = null;
            if (typeof backend.ToolsConfigGetV2 === 'function') {
                try {
                    const latest: any = await backend.ToolsConfigGetV2();
                    summary = {
                        catalog: latest && latest.presetCatalog,
                        presets: (latest && latest.presets || []).map((preset: any) => ({
                            id: preset.id, name: preset.name, group: preset.group, slots: preset.slots,
                        })),
                    };
                } catch (e) {
                    // 读回失败不影响同步结果本身
                }
            }
            flash('AI 已同步平台预设目录');
            mcpSettings()?.renderAll();
            return summary || {mode: 'sync'};
        }

        if (action === 'list_mcp_samples') {
            if (typeof backend.MCPSamplesList !== 'function') {
                throw new Error('当前后端版本不支持内置 MCP 示例（请重新构建或更新应用）');
            }
            return {samples: await backend.MCPSamplesList()};
        }
        if (typeof backend.MCPGetConfig !== 'function' || typeof backend.MCPWriteConfig !== 'function') {
            throw new Error('当前后端版本不支持 MCP 配置（请重新构建或更新应用）');
        }
        const current = await backend.MCPGetConfig();
        if (action === 'get_mcp_servers') {
            // v3 读口：来源 + 能力绑定 + 桥/预设元数据；密钥只回「是否已配置」。
            const view = mcpConfigView(current, mcp().getState(), externalToolsConfig().mcpBindings || {});
            if (typeof backend.ToolsConfigGetV2 === 'function') {
                try {
                    const toolsCfg: any = await backend.ToolsConfigGetV2();
                    return Object.assign({}, view, {
                        capabilities: toolsCfg && toolsCfg.config ? toolsCfg.config.capabilities : undefined,
                        presets: toolsCfg && toolsCfg.presets,
                        presetCatalog: toolsCfg && toolsCfg.presetCatalog,
                        bridges: toolsCfg && toolsCfg.bridges,
                    });
                } catch (e) {
                    // 读能力配置失败不阻塞来源视图
                }
            }
            return view;
        }
        const session = ctx && ctx.session;
        if (!session || !ctx.toolMessage) throw new Error('MCP 配置缺少会话上下文，无法请求确认');
        if (session.planMode === true) throw new Error('计划模式不修改 MCP 配置；退出计划模式后再操作');
        if (action === 'install_mcp_sample') {
            if (typeof backend.MCPSamplesList !== 'function' || typeof backend.MCPInstallSample !== 'function') {
                throw new Error('当前后端版本不支持内置 MCP 示例（请重新构建或更新应用）');
            }
            const id = aiTextOf(params.id).trim();
            if (!id) throw new Error('install_mcp_sample 需要 id');
            const list = await backend.MCPSamplesList();
            const sample = (list || []).find((item: any) => item.id === id);
            if (!sample) throw new Error('未知内置示例：' + id);
            if (sample.installed) return {installed: false, note: '该示例已经安装（同名服务器已存在）。'};
            const answer = await requestCommandApproval(session, ctx.toolMessage, {
                command: '安装内置 MCP 示例「' + sample.name + '」：\n' + sample.commandPreview +
                    '\n将启用工具 ' + sample.toolName + '（本机执行）。',
                cwd: 'MCP 内置示例',
                tool: 'install_mcp_sample',
            });
            if (!answer.approved) {
                return answer.cancelled ? '用户已停止生成，未安装示例。' : '用户未允许安装该内置示例。';
            }
            const result = await backend.MCPInstallSample(id);
            // 忽略原因：MCP 刷新失败由连接状态行体现
            Promise.resolve(mcp().refresh()).catch(() => {});
            // 必须走 render()（重读 mcp.json）而非 renderAll()：后者读的是模块内存里的旧 config，
            // 装完新 server 列表不会出现，要重开页面才刷新（用户实测）。
            mcpSettings()?.render();
            flash('AI 已安装内置 MCP 示例「' + sample.name + '」');
            return result;
        }
        if (action === 'set_mcp_server') {
            const source = params.server && typeof params.server === 'object' ? params.server : params;
            const plan = mergeMcpServerConfig(current, source);
            const preview = mcpServerCommandPreview(plan.server);
            const envKeys = Object.keys(plan.server.env || {}).sort();
            const answer = await requestCommandApproval(session, ctx.toolMessage, {
                command: (plan.created ? '新增' : '修改') + ' MCP 服务器「' + plan.name + '」\n' + preview +
                    (envKeys.length ? '\n环境变量键（值由用户填写）：' + envKeys.join(', ') : '') +
                    '\n该命令会在本机执行；工具授权仍需你在设置里勾选。',
                cwd: 'MCP 服务器（本机）',
                tool: 'set_mcp_server',
            });
            if (!answer.approved) {
                return answer.cancelled ? '用户已停止生成，MCP 配置未修改。' : '用户未允许修改 MCP 配置。';
            }
            await backend.MCPWriteConfig(plan.config);
            // 忽略原因：MCP 刷新失败由连接状态行体现
            Promise.resolve(mcp().refresh()).catch(() => {});
            mcpSettings()?.renderAll();
            flash('AI 已' + (plan.created ? '新增' : '修改') + ' MCP 服务器「' + plan.name + '」');
            return {
                ok: true,
                created: plan.created,
                name: plan.name,
                command: plan.server.command,
                argCount: plan.server.args.length,
                envKeys,
                note: '配置已保存。请让用户在 应用页面 → 外部工具 → MCP 服务器 → 该行「工具」里勾选要授权给 AI 的工具（默认全不勾）' +
                    (envKeys.length ? '，并在「编辑」里填写环境变量的值' : '') +
                    (plan.config.enabled === false ? '；MCP 客户端总开关当前是关闭的，需要用户开启' : '') + '。',
            };
        }
        if (action === 'delete_mcp_server') {
            const plan = planMcpServerDelete(current, params.name);
            if (!plan.deleted) return {deleted: false, note: plan.note};
            // 已配置密钥的来源是用户亲手配的资产：AI 不可删（与旧口径一致）。
            const hasSecret = Object.values((plan.server && plan.server.env) || {}).some((value: any) => String(value || '').startsWith('dpapi:'));
            if (hasSecret) {
                throw new Error('该来源已配置密钥，不可由 AI 删除；请让用户在外部工具页手动删除');
            }
            const answer = await requestCommandApproval(session, ctx.toolMessage, {
                command: '删除 MCP 服务器「' + plan.name + '」：' + mcpServerCommandPreview(plan.server) +
                    '\n其进程会停止，配置将被删除。',
                cwd: 'MCP 服务器（本机）',
                tool: 'delete_mcp_server',
            });
            if (!answer.approved) {
                return answer.cancelled ? '用户已停止生成，未删除。' : '用户未允许删除该 MCP 服务器。';
            }
            await backend.MCPWriteConfig(plan.config);
            // 忽略原因：MCP 刷新失败由连接状态行体现
            Promise.resolve(mcp().refresh()).catch(() => {});
            mcpSettings()?.renderAll();
            flash('AI 已删除 MCP 服务器「' + plan.name + '」');
            return {deleted: true, name: plan.name};
        }
        throw new Error('未知 MCP 配置动作：' + action);
    }

    return {runMcpConfigAction};
}

// ── 桌面控制进入前的输入闸（B16 自 ai-panel.js 迁入；安全路径）────────────────────
//
// 独立小工厂：deps 只有 backend（+ DESKTOP_MCP_SERVER 常量），行为测试
// test/ai/tools/ai-tools-guards.test.ts 直接构造它，不必拉起整个域。
// 消费口：plan-bundle 的 desktop.inputGuard（request_desktop_control 进入控制模式前硬闸）。
export type DesktopInputGuardDeps = {
    backend: any;
};

export function createDesktopInputGuard(deps: DesktopInputGuardDeps) {
    const {backend} = deps;

    // 进入控制模式前的硬闸，只认后端折算过的配置（MCPGetConfig）：
    //   · 内置执行器（desktopGo=true）：这一行必须已启用、带至少一项勾选，且是宿主合成的
    //     --desktop-worker 命令。放行的同时把本轮控制的归属交给后端（MCPDesktopControl /
    //     MCPDesktopHeartbeat）：空闲回收、急停与心跳续期都靠它。
    //   · 用户自备的 windows 服务：后端不接管，没有归属与心跳。上游 windows-mcp 默认 --control，
    //     用 WH_KEYBOARD_LL / WH_MOUSE_LL 低级钩子做「桌面所有权」：AI 操作期间吞掉全部物理键盘
    //     输入，且**只在 server 进程退出时释放**。用户实测：AI 主动退出控制模式后键盘仍然失效，
    //     必须关掉应用才恢复。所以启动参数必须带 --no-control 才放行。
    return async function desktopInputGuard() {
        if (typeof backend.MCPGetConfig !== 'function') return {ok: true};
        try {
            const cfg = await backend.MCPGetConfig();
            const row = cfg && cfg.mcpServers && cfg.mcpServers[DESKTOP_MCP_SERVER];
            if (!row || !row.command) {
                return {ok: false, message: '桌面控制尚未启用：请用户在 应用页面 → 外部工具 → 桌面操作 打开「启用桌面控制」开关后再试。'};
            }
            const args = Array.isArray(row.args) ? row.args : [];
            if (cfg.desktopGo === true) {
                if (row.enabled === true && args.length === 1 && args[0] === '--desktop-worker'
                    && Array.isArray(row.enabledTools) && row.enabledTools.length > 0
                    && typeof backend.MCPDesktopControl === 'function') {
                    return {ok: true, acquire: (id: string) => backend.MCPDesktopControl(id, true),
                        cancel: (id: string) => backend.MCPDesktopControl(id, false),
                        heartbeat: (id: string) => backend.MCPDesktopHeartbeat(id)};
                }
                return {ok: false, message: '桌面执行器未启用或配置无效。请在外部工具的桌面操作页勾选工具并启用。'};
            }
            if (!args.includes('--no-control')) {
                return {
                    ok: false,
                    message: '自备的桌面服务启动参数缺 --no-control：上游会启用低级键盘钩子接管物理输入，'
                        + 'AI 操作期间你的键盘会失效，且要等该进程退出才恢复。'
                        + '请让用户在 应用页面 → 外部工具 → 工具来源 的 windows 条目里加上这个参数，之后重试 enter。',
                };
            }
            return {ok: true};
        } catch (e) {
            return {ok: true}; // 读不到配置不阻塞（旧后端 / 权限异常），行为回退到上游默认
        }
    };
}

// ── tools 域长尾函数体（B16 自 ai-panel.js 迁入）────────────────────────────────
//
// 一族「tools / agent 域的薄实现」：外部能力来源判定、联网闸、扫描根、桌面可用性读口、
// MCP 活动审计、会话消息化分发等。它们之间互调（gateWebTarget → externalModeOf、
// resolveScanRoot → resolveReadPathWithApproval）走同一闭包，不需要 deps 键；
// 主文件与 tools-factory 经返回值直接引用成品。
export type ToolsFunctionsPorts = {
    backend: any;
    flash: (text: string, error?: boolean) => void;
    /** mcp 客户端模块（构造早于本工厂）：getter 保活。 */
    mcp: () => any;
    /** MCP 设置页模块（可能为 null）：getter 保活。 */
    mcpSettings: () => any;
    /** externalToolsConfig 是宿主 let（用户改绑定立刻生效）：getter，不拍快照。 */
    externalToolsConfig: () => any;
    requestCommandApproval: (...args: any[]) => any;
    currentScopeOf: (session: any) => any;
    sessionById: (id: any) => any;
    /** 工作区作用域路径解析（越界抛 {outOfWorkspace:true, absPath}）。 */
    aiResolveScopePath: (value: any, session: any, purpose?: any) => string;
    /** 应用数据根（宿主缓存的 Promise）。 */
    getAIAppDir: () => Promise<string>;
    /** 确认会话工作区自己的数据目录（.cadt）；缺省 = 没有该能力（行为不变）。 */
    ensureWorkspaceDataRoot?: (session: any) => Promise<string>;
    /** 路径可见性：全局已授权读根、应用操作开关与对模型的脱敏显示共用宿主口径。 */
    readAccess: {
        approvedReadRoots: () => unknown;
        appControlOn: () => boolean;
        aiDisplayPath: (path: string, root: string) => string;
    };
    /** 审批卡登记（读授权链用）。 */
    registerPendingApproval: (...args: any[]) => any;
    ensureProjectRules: (...args: any[]) => any;
    logPermission: (...args: any[]) => void;
    /** 会话作用域根（resolveScanRoot 的缺省起点）。 */
    sessionScopeRoot: (session: any) => string;
    /** 项目命令 / 域名规则（gateWebTarget 的会话规则）。 */
    commandRulesFor: (...args: any[]) => any;
    aiPathKey: (...args: any[]) => string;
    /** 宿主活动审计对象（可能为 null）：mcpLogActivity 用。 */
    activity: () => any;
    /** desktopAvail 是宿主 let（refreshDesktopAvailability 的缓存结果）：getter 保活。 */
    desktopAvail: () => any;
    /** 桌面 MCP 工具数读口（desktopMod.installedCount()）。 */
    desktopInstalledCount: () => number;
    /** 会话信箱模块（构造晚于本工厂）：getter 保活（agentToolHandler 用）。 */
    notices: () => any;
    /** 子代理模块（构造晚于本工厂）：getter 保活（agentToolHandler 用）。 */
    subagents: () => any;
};

export type ToolsFunctionsDomain = {
    lightWindows: ReturnType<typeof createLightWindowDomain>;
    resolveReadPathWithApproval: (...args: any[]) => Promise<any>;
    runMcpConfigAction: (...args: any[]) => Promise<any>;
    externalMcpToolNames: (...args: any[]) => any;
    externalModeOf: (...args: any[]) => any;
    externalProviderHost: (...args: any[]) => any;
    desktopInstalledForUI: (...args: any[]) => boolean;
    getAIHomeDir: (...args: any[]) => Promise<string>;
    getAIBuiltinSkillsDir: (...args: any[]) => Promise<string>;
    readVideoFile: (...args: any[]) => Promise<any>;
    resolveScanRoot: (...args: any[]) => Promise<any>;
    gateWebTarget: (...args: any[]) => Promise<any>;
    gateWebRule: (...args: any[]) => Promise<any>;
    mcpLogActivity: (...args: any[]) => void;
    fileNameOf: (...args: any[]) => any;
    stringList: (...args: any[]) => any;
    desktopInputGuard: (...args: any[]) => Promise<any>;
    agentToolHandler: (...args: any[]) => any;
};

export function createToolsFunctionsDomain(ports: ToolsFunctionsPorts): ToolsFunctionsDomain {
    const {approvedReadRoots, appControlOn, aiDisplayPath} = ports.readAccess;
    const {backend, flash, mcp, mcpSettings, externalToolsConfig, requestCommandApproval,
        currentScopeOf, sessionById, aiResolveScopePath, getAIAppDir,
        registerPendingApproval, ensureProjectRules, logPermission, sessionScopeRoot,
        commandRulesFor, aiPathKey, activity, desktopAvail, desktopInstalledCount,
        notices, subagents} = ports;
    // 读侧的数据目录确认（宿主注入；缺省 = 没有该能力，行为不变）。
    const ensureWorkspaceDataRoot = ports.ensureWorkspaceDataRoot;

    // B11：读授权链与 MCP 配置动作的执行体在本工厂内（原 ai-panel.js 闭包函数迁入，
    // 函数体逐字保持；宿主符号经端口）。
    const readApproval = createReadApprovalResolver({
        currentScopeOf, sessionById, aiResolveScopePath, getAIAppDir, approvedReadRoots,
        registerPendingApproval, ensureProjectRules, logPermission,
        ensureWorkspaceDataRoot: ports.ensureWorkspaceDataRoot,
    });
    const {resolveReadPathWithApproval} = readApproval;
    const mcpConfigRunner = createMcpConfigRunner({
        backend, flash, mcp, mcpSettings, externalToolsConfig, requestCommandApproval,
    });
    const {runMcpConfigAction} = mcpConfigRunner;
    const desktopInputGuard = createDesktopInputGuard({backend});

    // 外部能力来源的三个读口（B16 自 ai-panel.js 迁入）：externalToolsConfig 是宿主 let，
    // 一律经 getter 读，用户的开关改动立刻生效。
    function externalMcpToolNames() {
        return mcp().mcpToolDefs().map((def: any) => def.name);
    }

    function externalModeOf(capability: any) {
        const defs = (mcp().mcpToolDefs ? mcp().mcpToolDefs() : []) as any[];
        return effectiveExternalMode(externalToolsConfig(), capability, defs.map((def: any) => def.name),
            (source: string, tool: string) => {
                const hit = defs.find((def: any) => def.mcpServer === source && def.mcpRawName === tool);
                return hit ? hit.name : 'mcp__' + source + '__' + tool;
            });
    }

    // 审批卡/结果行要显示「这次请求实际发往哪里」：v3 按能力槽的第一个后端取来源名。
    // 内置实现无外发目标（返回内置标识）；MCP 后端返回「来源 · 工具」，审批卡据此明示目的地。
    function externalProviderHost(capability?: any) {
        if (!capability) return '';
        const backend = externalSlotBackends(externalToolsConfig(), capability)[0];
        if (!backend) return '';
        if (backend.builtin) return '内置实现（' + backend.builtin + '）';
        return String(backend.source || '') + (backend.tool ? ' · ' + backend.tool : '');
    }

    // 同步读口（菜单 / 设置项置灰用）：判定还没跑过时退回旧口径（工具数 > 0）。
    // 装了但没连上也返回 true——否则用户被置灰的开关挡住，没有入口去修。
    // desktopAvail 的真身判定与缓存仍在宿主（refreshDesktopAvailability，B16 不迁）。
    function desktopInstalledForUI() {
        const avail = desktopAvail();
        if (avail && avail.kind) return avail.kind !== DESKTOP_AVAILABILITY.NOT_INSTALLED;
        return desktopInstalledCount() > 0;
    }

    // 技能来源目录的两次解析（各带 Promise 缓存；缓存随本域走，语义与宿主闭包版一致）。
    let homeDirPromise: any = null;
    function getAIHomeDir() {
        if (!homeDirPromise) {
            homeDirPromise = Promise.resolve(backend.AIHomeDir ? backend.AIHomeDir() : '')
                .then((dir: any) => aiNormalizePath(dir || ''))
                .catch(() => '');
        }
        return homeDirPromise;
    }

    let builtinSkillsDirPromise: any = null;
    function getAIBuiltinSkillsDir() {
        if (!builtinSkillsDirPromise) {
            builtinSkillsDirPromise = Promise.resolve(backend.AIBuiltinSkillsDir ? backend.AIBuiltinSkillsDir() : '')
                .then((dir: any) => aiNormalizePath(dir || ''))
                .catch(() => '');
        }
        return builtinSkillsDirPromise;
    }

    function readVideoFile(path: any) {
        if (!backend.ReadVideoAsDataURL) throw new Error('当前版本不支持读取视频');
        return backend.ReadVideoAsDataURL(path);
    }

    // 扫描类工具（search_text / glob）的起点解析：缺省用范围根；显式 path 走 read_file
    // 同一条授权链（点名 / 已批准根 / 按档审批），并额外要求是已存在目录——Go 扫描
    // 会把文件路径静默改成父目录，实际范围会比模型预期的大。目录校验放在审批之前，
    // 避免让用户批准一个不存在的路径。两条路径都先过 appDataAccessVerdict
    //（full 放行 / read 硬拒 / edit·auto 弹卡；扫描起点包含应用数据目录同样按档分流）。
    async function resolveScanRoot(ctx: any, toolName: string, inputPath: any, opts?: any) {
        const start = aiTextOf(inputPath).trim();
        if (!start) {
            const scopeRoot = sessionScopeRoot(ctx && ctx.session) || '';
            if (!scopeRoot) {
                return {ok: false, message: '当前没有工作区范围，请先打开文件或文件夹，或用 path 指定目录'};
            }
            // 默认扫描根与显式 path 走同一条授权链，口径一致：工作区若覆盖应用数据目录，
            // read 档硬拒 / edit·auto 弹审批卡 / full 放行（resolveReadPathWithApproval 内
            // verdict=ask 时不提前返回、继续走审批）。此前这里直接拒绝不弹卡，与显式分支不一致。
            return resolveReadPathWithApproval(ctx, toolName, scopeRoot, {scanRoot: true})
                .then((r: any) => r.ok ? {ok: true, path: r.path} : r);
        }
        let abs = '';
        try {
            abs = aiResolveScopePath(start, ctx && ctx.session, 'directory');
        } catch (e) {
            const err = e as any;
            if (!err || !err.outOfWorkspace) throw e;
            abs = err.absPath;
        }
        if (backend.GetPathInfo) {
            let info = null;
            try {
                info = await backend.GetPathInfo(abs);
            } catch (e) {
                info = null;
            }
            if (!info) return {ok: false, message: '路径不存在或不可访问：' + abs};
            if (!info.isDir) {
                // search_text 允许直接传单个文件：授权粒度与 read_file 相同（父目录），
                // 扫描根取父目录，调用方再把结果缩到这一个文件。
                if (!(opts && opts.allowFile && toolName === 'search_text')) {
                    return {ok: false, message: 'path 必须是目录：' + start + '（读单个文件请用 read_file）'};
                }
                const approved = await resolveReadPathWithApproval(ctx, toolName, start, {scanRoot: false});
                if (!approved.ok) return approved;
                // 后端支持 FileOnly 时直接以文件为根（只扫这一个文件）；
                // 旧后端不支持该选项，退回父目录 + 文件名 pattern。
                return {ok: true, path: approved.path, fileOnly: true, parent: readRootDirOf(approved.path)};
            }
        }
        return resolveReadPathWithApproval(ctx, toolName, start, {scanRoot: true});
    }

    // gateWebRule 只判项目域名规则（deny 直接拒绝、ask 弹审批）：联网工具与内嵌浏览器导航共用。
    // 返回 null 表示放行，返回字符串表示本次调用要原样回给模型的说明。
    async function gateWebRule(target: any, ctx: any, toolName: string) {
        const isImage = toolName === 'read_image';
        const subject = isImage ? '读取网络图片' : '网页抓取';
        const hostSubject = webRuleSubject(target);
        if (!hostSubject) return null;
        const rules = await ensureProjectRules(false, ctx?.session);
        const session = ctx && ctx.session;
        const sessionRule = session
            ? matchCommandRule(commandRulesFor(session), target, aiPathKey('网络请求'))
            : null;
        const decision = decidePermission({
            scope: currentScopeOf(session),
            kind: 'web',
            rules,
            subject: hostSubject,
            sessionAllow: !!sessionRule,
        });
        logPermission('web', hostSubject, decision.decision, decision.source, decision.rule);
        if (decision.decision === 'deny') {
            throw new Error('项目权限规则禁止访问该域名：' + hostSubject + '（规则 ' + decision.rule + '）');
        }
        if (decision.decision === 'ask') {
            if (!session || !ctx.toolMessage) throw new Error(subject + '缺少会话上下文');
            const answer = await requestCommandApproval(session, ctx.toolMessage, {
                command: target,
                cwd: '网络请求',
                tool: toolName,
                web: true,
            });
            if (!answer.approved) {
                return answer.cancelled
                    ? '用户已停止生成，未抓取网页。'
                    : (isImage ? '用户未允许读取该地址：' : '用户未允许抓取该网页：') + target;
            }
        }
        return null;
    }

    // gateWebTarget 联网工具（web_fetch / 网图 / 隐藏读取）的目标闸门：
    // 「网页抓取」来源开关 → 项目域名规则。内嵌浏览器（browser_navigate）只走 gateWebRule：
    // 它不依赖外部抓取服务，不应被「网页抓取来源=关闭」一起停用。
    // 内网 / 保留地址不在这里判，由 Go 侧 webValidateURL 兜底（两处入口都过它）。
    async function gateWebTarget(target: any, ctx: any, toolName: string) {
        const isImage = toolName === 'read_image';
        if (externalModeOf('fetch') === 'off') {
            throw new Error(isImage
                ? '读取网络图片已被用户关闭（应用页面 → 外部工具：「网页抓取」为关闭时网图一并停用）'
                : '网页抓取已被用户关闭（应用页面 → 外部工具）');
        }
        return gateWebRule(target, ctx, toolName);
    }

    // MCP 工具调用的活动审计（FNV-1a 8 位 hex 只用于比对「是不是同一个调用」，不接触原文）。
    function mcpLogActivity(route: any, name: string, input: any, status: any, ms: any) {
        const act = activity();
        if (!act) return;
        const keys = input && typeof input === 'object' ? Object.keys(input).sort() : [];
        let bytes = 0;
        let hash = '';
        try {
            const raw = JSON.stringify(input || {});
            bytes = raw.length;
            let h = 0x811c9dc5;
            for (let i = 0; i < raw.length; i++) {
                h ^= raw.charCodeAt(i);
                h = Math.imul(h, 0x01000193) >>> 0;
            }
            hash = h.toString(16).padStart(8, '0');
        } catch (e) { /* 忽略原因：能力配置读取失败不阻塞来源视图 */ }
        act.log('mcp.tool', (route ? route.server + '/' + route.rawName : name), {
            keys, bytes, hash, openWorld: !!(route && route.openWorld), status, ms,
        }, {actor: 'ai', noRel: true});
    }

    function fileNameOf(path: any) {
        return String(path || '').split(/[\\/]/).pop() || '文件';
    }

    function stringList(value: any) {
        return Array.isArray(value) ? value.map((item: any) => aiTextOf(item).trim()).filter(Boolean) : [];
    }

    // 会话消息化工具的执行分发（agent_send / agent_stop / wait_agent / agent_compact /
    // session_list / session_send）：执行体按阶段落在 ai-subagents.js 与 ai-agent-notices.js，
    // panel 只保留这一个薄分发。各工具在自己阶段才进 AI_TOOL_DEFS，未启用阶段模型调不到。
    function agentToolHandler(name: string, input: any, ctx: any) {
        // 会话间投递（阶段 H）：执行体在 ai-agent-notices.js（信箱的正式化）
        if (name === 'session_list') return notices().sessionListText(input);
        if (name === 'session_send') return notices().sendToSessions(input, ctx);
        return subagents().handleAgentTool(name, input, ctx);
    }

    return {
        lightWindows: createLightWindowDomain({
            manage: (...args) => backend.ManageLightEditor(...args),
            enabled: () => appControlOn() && typeof backend?.ManageLightEditor === 'function',
            scope: currentScopeOf, root: sessionScopeRoot, sessionById, approvedRoots: approvedReadRoots,
            readPath: resolveReadPathWithApproval, displayPath: aiDisplayPath,
        }),
        resolveReadPathWithApproval,
        runMcpConfigAction,
        externalMcpToolNames,
        externalModeOf,
        externalProviderHost,
        desktopInstalledForUI,
        getAIHomeDir,
        getAIBuiltinSkillsDir,
        readVideoFile,
        resolveScanRoot,
        gateWebTarget,
        gateWebRule,
        mcpLogActivity,
        fileNameOf,
        stringList,
        desktopInputGuard,
        agentToolHandler,
    };
}
