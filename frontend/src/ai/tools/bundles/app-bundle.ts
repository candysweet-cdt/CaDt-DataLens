// app-bundle.ts：app_control 的执行体（T5 自 ai-panel.js 的 executeToolInner switch 抽出）。
//
// 这是单块最大的一支（202 行），也是最需要小心的一支：它把「应用操作」的全部闸门串在一条
// 链上。搬动时**一行判定顺序都没改**，因为顺序本身就是策略：
//
//   ① 总开关 → action 非空
//   ② 计划模式白名单（便签写 / 书签增删 / click / 设置写 / 群聊发言 / 插件装卸 /
//      生命周期钩子 / 认知开关 / 桌面控制申请 / 浏览器接管，外加旧别名 —— 别名不能成为
//      计划模式的绕行通道）
//   ③ 只读动作直通（会话统计 / 用量 / 健康 / 权限概览 / 压缩请求）
//   ④ 桌面控制申请必须弹审批卡（全档必弹，含完全权限）
//   ⑤ open_browser_tab 的 file:// 与 browser_navigate 同一条读权限链
//      —— 这条 UI 动作不能成为绕过工作区外读取审批的旁路
//   ⑥ 接管态的标签禁止 AI 关闭（宿主按 protectedId 拒绝，防模型用 name/url 定位绕过）
//   ⑦ 执行（MCP 配置动作走单独路由；其余走宿主动作桥，第 5 参把「高危动作要审批」
//      的通道交给宿主）
//
// 视觉与贴图两条后处理也在这里：screenshot 回传的 base64 要转成图片消息；get_memo 的贴图
// 要过归一化 + 预算 + queueSessionImage（排到工具批次结束再落盘，避免插在
// assistant(tool_calls) 与 tool 结果之间被服务端拒收），且**绝不把 data URL 塞回工具结果**。

import {aiTextOf} from '../../core/ai-constants.ts';

// C 类纯函数：原本经 deps 传入，现直接 import（依赖倒置 R1）。
// prepareImagePayload 不在此列——它触 canvas（DOM），不是纯函数，仍是依赖。
import {aiNormalizeImage} from '../../core/ai-constants.ts';
import {normalizeFileUrlTarget} from '../ai-file-tools.ts';
import {isLightWindowAction, type createLightWindowDomain} from '../ai-light-windows.ts';
import {normalizeAppMessage} from '../../security/ai-app-message.ts';
import {checkRequestBudget} from '../ai-image-policy.ts';
import {resolveSessionBrowserTabId, resolveBrowserTabAdoption, resolveBrowserTabPersist} from '../ai-browser-tools.ts';
import type {ImageLimits} from '../ai-image-policy.ts';

/** 宿主动作桥的返回：视觉 / 贴图两类后处理消费的字段 + 其余动作的透传载荷。 */
type HostActionResult = {
    image?: unknown;
    mime?: unknown;
    name?: unknown;
    images?: unknown;
    scope?: unknown;
    text?: unknown;
    missingImages?: unknown;
} & Record<string, unknown>;

export type AppBundleDeps = {
    /** 总开关（设置 → AI → 权限）。 */
    appControlOn: () => boolean;
    /** 宿主动作桥 + 已注册动作名。 */
    host: {
        lightWindows?: Pick<ReturnType<typeof createLightWindowDomain>, 'run'>;
        releaseBrowserActions?: (id:string)=>Promise<void>;
        /** 执行宿主动作（不存在 = 当前宿主不支持）；第 5 参是高危动作的审批发起口。 */
        run: (action: string, params: Record<string, unknown>, scope: string, sessionId: string,
            approve: (spec: unknown) => Promise<unknown>) => Promise<HostActionResult | string>;
        /** 已注册的动作名（错误提示里列可用动作）。 */
        names: () => string[];
    };
    /** 报告类模块（会话统计 / 环境自检 / 权限概览）。 */
    reports: {
        insight: {
            sessionStatsText: (session: unknown, params: Record<string, unknown>) => Promise<unknown> | unknown;
            usageStatsText: (params: Record<string, unknown>) => Promise<unknown> | unknown;
            requestCompactAction: (ctx: unknown, params: Record<string, unknown>) => Promise<unknown> | unknown;
        };
        health: {healthText: (session: unknown) => Promise<unknown> | unknown};
        permissions: {permissionsText: (session: unknown, params: Record<string, unknown>, rules: unknown) => Promise<unknown> | unknown};
    };
    /** 权限链：项目规则、权限档、动作审批、读授权。 */
    permissions: {
        projectRules: (force: boolean, session?: unknown) => Promise<unknown>;
        scopeOf: (session: unknown) => string;
        requestAction: (session: unknown, toolMessage: unknown, spec: unknown) => Promise<unknown>;
        readPath: (ctx: unknown, toolName: string, path: unknown) => Promise<{ok: boolean; message?: string}>;
    };
    /** MCP 配置动作（应用页面 → 外部工具）。 */
    mcpConfig: {
        actions: string[];
        run: (action: string, params: Record<string, unknown>, ctx: unknown) => Promise<HostActionResult | string>;
    };
    /** 桌面控制申请。 */
    requestDesktopControl: (ctx: unknown, params: Record<string, unknown>) => Promise<unknown>;
    /** 跨 harness 消息信箱开关申请（全档必弹；执行体在 AI 面板）。 */
    requestBridgeMailbox: (ctx: unknown, params: Record<string, unknown>) => Promise<unknown>;
    /** 会话落盘。 */
    persistSessions: () => void;
    /** 会话条目。 */
    entryOf: (session: unknown) => {modalities?: {image?: boolean}} | null | undefined;
    /** 图片链：上限、载荷准备、会话内排队投递。 */
    images: {
        limits: () => ImageLimits;
        maxBase64: number;
        preparePayload: (dataUrl: unknown, opts: {
            maxDim?: number; maxPixels?: number; maxDimension?: number; maxBase64?: number; name?: string;
        }) => Promise<unknown>;
        queueToSession: (session: unknown, message: unknown) => void;
    };
};

export function createAppControlToolHandlers(deps: AppBundleDeps) {
    return {
        app_control: async (input: any, ctx: any) => {
            if (!deps.appControlOn()) throw new Error('应用操作已被禁用（设置 → AI → 权限 → AI 工具权限）');
            if (typeof deps.host.run !== 'function') throw new Error('当前宿主不支持应用操作桥');
            const action = aiTextOf(input.action).trim();
            if (!action) throw new Error('action 为空；先用 skill_use 加载 app-operations 获取动作索引，或用 query_app_action 查动作');
            // 与 MCP 配置一样在 AI 域内分发：会话授权、取消和审批不能靠宿主焦点反推。
            if (isLightWindowAction(action)) {
                if (!deps.host.lightWindows) throw new Error('当前宿主不支持轻量编辑窗。');
                return deps.host.lightWindows.run(action, input.params, ctx);
            }
            // 快捷便签的写动作：用户可见的面板，批准计划前写入会误导用户（get_memo 只读不受限）
            if (ctx && ctx.session && ctx.session.planMode === true &&
                (action === 'add_memo' || action === 'update_memo' || action === 'remove_memo')) {
                throw new Error('计划模式下禁止写快捷便签：面板用户可见，属于执行阶段，等用户批准计划后再写（读取用 get_memo 不受限）。');
            }
            // 书签是用户可见的编辑器状态：计划模式下只许看和跳，不许增删
            if (ctx && ctx.session && ctx.session.planMode === true &&
                (action === 'add_bookmark' || action === 'remove_bookmark' || action === 'clear_bookmarks')) {
                throw new Error('计划模式下禁止增删书签：书签是用户可见的编辑器状态，属于执行阶段，等用户批准计划后再改（list_bookmarks / goto_bookmark 不受限）。');
            }
            // 界面点击是执行阶段：可能真实改变应用状态（保存 / 删除 / 切换数据），批准计划前不许
            if (ctx && ctx.session && ctx.session.planMode === true && action === 'click') {
                throw new Error('计划模式下禁止界面点击：点击会真实改变应用状态，属于执行阶段，等用户批准计划后再点（get_state / screenshot 不受限）。');
            }
            // 设置写入 / 生命周期钩子配置 / 群聊发言 / 插件安装卸载都会真实改变状态或触发模型调用：批准计划前不许
            if (ctx && ctx.session && ctx.session.planMode === true &&
                ['set_setting_row', 'send_group_message', 'install_plugin', 'uninstall_plugin',
                    'add_lifecycle_hook', 'update_lifecycle_hook', 'remove_lifecycle_hook',
                    // 认知索引启停是应用功能开关：与设置写入同一执行阶段语义
                    'cognition_toggle',
                    // 桌面控制授权是会话状态变更 + 让 AI 接管键鼠：批准计划前不许申请
                    'request_desktop_control',
                    // 接管用户浏览器标签是会话能力变更 + 读取用户已登录页面：批准计划前不许申请
                    'adopt_browser_tab',
                    // 跨 harness 消息开关是应用级注入面变更：批准计划前不许申请
                    'request_bridge_mailbox',
                    // 旧名（pre-command 时代）同样拦：别名不能成为计划模式的绕行通道
                    'add_pre_command', 'update_pre_command', 'remove_pre_command'].includes(action)) {
                throw new Error('计划模式下禁止 ' + action + '：该动作会真实改变应用状态或触发模型调用，属于执行阶段，等用户批准计划后再执行（设置树 / 群列表等只读动作不受限）。');
            }
            // 会话统计（只读）：本会话或按 sessionId 读别的会话（read 档仅本会话）。
            // 读范围判定与装配在 insightMod 内，这里只做薄转发。
            if (action === 'get_session_stats') {
                return await deps.reports.insight.sessionStatsText(ctx && ctx.session, (input.params && typeof input.params === 'object') ? input.params : {});
            }
            // 本机用量账本（只读、不发网络：读的是本地派生统计库）
            if (action === 'get_usage_stats') {
                return await deps.reports.insight.usageStatsText((input.params && typeof input.params === 'object') ? input.params : {});
            }
            // 压缩请求：read 拒绝 / edit+auto 审批 / full 直通；语义是「登记意图、轮末执行」
            if (action === 'compact_session') {
                return await deps.reports.insight.requestCompactAction(ctx, (input.params && typeof input.params === 'object') ? input.params : {});
            }
            // 环境自检（只读聚合）：版本 / 配置 / 工具面 / 当前会话 / 统计库
            if (action === 'get_health') {
                return await deps.reports.health.healthText(ctx && ctx.session);
            }
            // 权限概览（只读）：现场探针问 decidePermission / 能力表，不维护静态矩阵
            if (action === 'get_permissions') {
                const rules = await deps.permissions.projectRules(false, ctx?.session);
                return deps.reports.permissions.permissionsText(ctx && ctx.session,
                    (input.params && typeof input.params === 'object') ? input.params : {}, rules);
            }
            // 桌面控制申请必须由用户在审批卡上批准（全档必弹，含完全权限）；执行体在本闭包内
            // （要 session 与 pendingApprovals 通道），故不进 runAppAction 的 switch。
            if (action === 'request_desktop_control') {
                return await deps.requestDesktopControl(ctx, input.params || {});
            }
            // 跨 harness 消息开关：同样全档必弹（含完全权限），执行体在 AI 面板闭包内（要审批通道 + 落盘）
            if (action === 'request_bridge_mailbox') {
                return await deps.requestBridgeMailbox(ctx, input.params || {});
            }
            const params = (input.params && typeof input.params === 'object' && !Array.isArray(input.params)) ? input.params : {};
            // open_browser_tab 的 file:// 与 browser_navigate 同一条读权限链：这条 UI 动作
            // 不能成为绕过工作区外读取审批的旁路（用户手动在地址栏打开不受影响）
            if (action === 'open_browser_tab') {
                const rawUrl = aiTextOf(params.url).trim();
                if (/^file:/i.test(rawUrl)) {
                    const local = normalizeFileUrlTarget(rawUrl);
                    if (!local.ok) throw new Error(local.reason);
                    const resolved = await deps.permissions.readPath(ctx, 'open_browser_tab', local.path);
                    if (!resolved.ok) throw new Error(resolved.message);
                    params.url = local.url;
                }
            }
            // 接管态的标签禁止 AI 关闭：宿主侧按 protectedId 拒绝（模型可能用 name/url 而非 id
            // 定位，所以守卫放宿主）。browser_close 工具侧另有独立拦截，双保险。
            if (action === 'close_browser_tab' && ctx && ctx.session && ctx.session.browserTabAdopted) {
                params.protectedId = ctx.session.browserTabId;
            }
            let result;
            try {
                result = deps.mcpConfig.actions.includes(action)
                    ? await deps.mcpConfig.run(action, params, ctx)
                    // 第 4 参传调用者自己的会话 id：后台会话（用户已切到别的会话）调 get_ai /
                    // ai_rename_session 时，宿主据此区分「调用者自己」与「面板当前查看的会话」，
                    // 不传 id 的改名默认改自己，不会误改前台会话。
                    // 第 5 参：需要用户批准的高危动作（危险设置 / 装删插件）经此发起动作审批
                    : await deps.host.run(action, params, deps.permissions.scopeOf(ctx && ctx.session),
                        ctx && ctx.session ? ctx.session.id : '',
                        (spec: any) => deps.permissions.requestAction(ctx && ctx.session, ctx && ctx.toolMessage, spec));
            } catch (e: any) {
                const known = typeof deps.host.names === 'function' ? deps.host.names() : null;
                const hint = Array.isArray(known) && known.length ? '可用动作：' + known.join(', ') : '可用动作见 app-operations 技能，或用 query_app_action 查询';
                throw new Error(((e && e.message) || String(e)) + '（' + hint + '）');
            }
            // 视觉动作（screenshot）：宿主回传 base64 PNG，转成图片消息附加给模型
            if (result && typeof result === 'object' && result.image) {
                if (!ctx || !ctx.session) throw new Error('缺少会话上下文');
                const normalized = aiNormalizeImage({
                    mime: result.mime || 'image/png',
                    data: result.image,
                    name: result.name || '应用截图',
                });
                if (!normalized) throw new Error('截图数据无法解析（可能超过图片大小上限）');
                ctx.session.messages.push({
                    role: 'user',
                    content: '[应用窗口截图（app_control · screenshot 自动附加）]',
                    images: [normalized],
                    app: normalizeAppMessage({kind: 'app', label: '应用截图', icon: 'camera'}),
                    ts: Date.now(),
                });
                deps.persistSessions();
                return '截图已捕获并作为图片附加到对话（下一轮请求模型可见）。';
            }
            // get_memo：便签命中条目带贴图时，宿主把图片 data URL 一并回传（内存态，
            // 不写 memo.json）。与 read_image 共用「归一化 + queueSessionImage」链——
            // 排到工具批次结束再落盘，避免中途 push 插在 assistant(tool_calls) 与 tool
            // 结果之间被服务端拒收。回给模型的文本里剥掉 data URL，只留路径清单与附加说明。
            if (action === 'get_memo' && result && typeof result === 'object' && Array.isArray(result.images)) {
                const memoImages = result.images;
                const base = {scope: result.scope, text: result.text};
                // 工具结果最终走 String(result) 进对话（executeTool 收尾），所以这里必须
                // 自己序列化：只带 text + 说明，**绝不能把 data URL 塞回工具结果**（会撑爆上下文）。
                const finish = (extra: any) => JSON.stringify(Object.assign({}, base, extra || {}));
                // 宿主侧读取失败的贴图先转成文本提示（即使一张都没读成，也不能静默丢）
                const notes: string[] = [];
                for (const rel of (Array.isArray(result.missingImages) ? result.missingImages : [])) {
                    notes.push('贴图 ' + String(rel).split(/[\\/]/).pop() +
                        ' 无法读取，请 read_image 指定某张。');
                }
                if (!memoImages.length) {
                    return finish(notes.length ? {imageNote: notes.join(' ')} : {});
                }
                if (!ctx || !ctx.session) {
                    notes.push('当前没有会话，便签贴图未附加到对话。');
                    return finish({imageNote: notes.join(' ')});
                }
                const chatEntry = deps.entryOf(ctx.session);
                if (chatEntry && chatEntry.modalities && chatEntry.modalities.image === false) {
                    notes.push('当前模型未启用图像输入，便签贴图未附到对话；可让用户换用支持图像输入的模型。');
                    return finish({imageNote: notes.join(' ')});
                }
                const limits = deps.images.limits();
                const normalized: any[] = [];
                for (const img of memoImages) {
                    if (normalized.length >= limits.maxImagesPerMessage) {
                        notes.push('便签贴图数量超过每次消息上限（' + limits.maxImagesPerMessage +
                            ' 张），其余未附加，请用 get_memo 的过滤参数缩小范围。');
                        break;
                    }
                    const rel = String((img && img.rel) || '').split(/[\\/]/).pop() || '便签贴图';
                    try {
                        const payload = await deps.images.preparePayload(img && img.dataUrl, {
                            maxDim: limits.maxNormalizedDimension,
                            maxPixels: limits.maxImagePixels,
                            maxDimension: limits.maxImageDimension,
                            maxBase64: deps.images.maxBase64,
                            name: rel,
                        });
                        const one = aiNormalizeImage(payload);
                        if (!one) throw new Error('图片数据无法解析');
                        normalized.push(one);
                    } catch (e) {
                        // 不静默丢弃：超限/无法读取的贴图留一句文本指引，模型可再调 read_image 定点查看
                        notes.push('贴图 ' + rel + ' 图片过大或无法读取，请 read_image 指定某张。');
                    }
                }
                // 单张按上限降采样/压缩后，还要过一遍整条消息的预算：
                // 超预算就逐张退掉（末尾补文本提示），不能让整轮请求被服务商拒收。
                while (normalized.length && !checkRequestBudget(limits, normalized).ok) {
                    normalized.pop();
                    notes.push('便签贴图合计超过单条消息预算，部分未附加，请用 get_memo 的过滤参数缩小范围。');
                }
                if (normalized.length) {
                    deps.images.queueToSession(ctx.session, {
                        role: 'user',
                        content: '[便签贴图（get_memo 自动附加，' + normalized.length + ' 张）]',
                        images: normalized,
                        app: normalizeAppMessage({kind: 'read-image', label: '便签贴图', icon: 'image'}),
                        ts: Date.now(),
                    });
                }
                return finish({
                    attachedImages: normalized.length,
                    imageNote: notes.length ? notes.join(' ') : '',
                });
            }
            // app_control 的 open_browser_tab / adopt_browser_tab / close_browser_tab 与
            // browser_* 工具共享会话标签页身份：否则 AI 用它打开网页后，browser_screenshot
            // 走 ensureBrowserTab 看不到 id 会另开 about:blank「新标签页」，截到白图
            // （高频 bug）。adopt 成功时同时置接管态（禁止 AI 关闭）。
            if (ctx && ctx.session && (action === 'open_browser_tab' || action === 'adopt_browser_tab' || action === 'close_browser_tab')) {
                const nextId = resolveSessionBrowserTabId(action, params, result, ctx.session.browserTabId);
                const nextAdopted = resolveBrowserTabAdoption(action, result, ctx.session.browserTabAdopted);
                const nextPersist = resolveBrowserTabPersist(action, params, result, ctx.session.browserTabPersist);
                const previous=ctx.session.browserTabId;
                if (nextId !== ctx.session.browserTabId || nextAdopted !== ctx.session.browserTabAdopted
                    || nextPersist !== (ctx.session.browserTabPersist === true)) {
                    ctx.session.browserTabId = nextId;
                    ctx.session.browserTabAdopted = nextAdopted;
                    ctx.session.browserTabPersist = nextPersist;
                    deps.persistSessions();
                    // A pending receipt must never continue into an adopted tab.
                    for (const id of new Set([previous,nextAdopted?nextId:null])) {
                        if (id && deps.host.releaseBrowserActions)
                            // 忽略原因：清理旧标签页的待处理回执是尽力而为，失败不阻断新标签页接管。
                            await deps.host.releaseBrowserActions(id).catch(()=>{});
                    }
                }
            }
            return result === undefined ? 'OK' : (typeof result === 'string' ? result : JSON.stringify(result));
        },
    };
}
