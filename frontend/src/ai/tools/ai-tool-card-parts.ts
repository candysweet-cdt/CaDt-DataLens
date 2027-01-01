import {Button} from '../../core/ui/public.ts';
// ai/tools/ai-tool-card-parts.ts：工具卡里的独立渲染片段（审批体 / 工具元数据 / diff 渲染）。

import {iconSvg} from '../../core/icons.ts';
import {desktopApprovalNote} from '../desktop/app-approval.ts';
import {createFileIcon} from '../../core/fileicons.ts';
import {enhanceWidgets, parkWidgetsForRerender, restoreParkedWidgets} from '../../core/render/widget.ts';
import {saveDiagramExport} from '../../core/render/diagram-export.ts';
import {aiFormatTime, aiTextOf} from '../core/ai-constants.ts';
import {workspaceDataSubPath} from '../../core/workspace/workspace-profile-path.ts';
import {parseJson} from '../../core/json/json-safe.ts';
import {diffNoDigits} from '../chat/ai-diff-view.ts';
import {agentLevelText} from '../group/ai-team-model.ts';
import {formatCommandDuration} from './ai-terminal-tools.ts';
import {answerThinkingDefaultCollapsed} from '../chat/ai-always-collapse.ts';
import {CONTINUATION_PROMPT, truncatedNotice} from '../chat/ai-truncation.ts';
import {isolationPrefixHint, worktreeModelPrefix} from './ai-worktree.ts';
import {isChatSession} from '../session/ai-session-scope.ts';

// ── 本文件内容 ──
// 从宿主文件机器筛选外提：不碰任何可变状态、不调用其他工厂内函数。
// 共 15 个函数。对外只经 createXxx 工厂暴露，与宿主保持同一套 deps 形态。

export type ToolCardPartsDeps = any;

export function createToolCardParts(deps: ToolCardPartsDeps) {
    // 宿主 ctx 里的少数几项（与原宿主同一套形状）
    const copyText = deps.copyText;
    const flash = deps.flash;
    const backend = deps.backend || null;
    const renderMarkdown = deps.renderMarkdown;
    const renderMermaidBlocks = deps.renderMermaidBlocks;
    const openExternal = deps.openExternal;
    // 保存卡片产物后在标签页中打开（主窗 openTargets；浮窗未注入时只提示已保存）
    const openTargets = typeof deps.openTargets === 'function' ? deps.openTargets : null;
    const settings = deps.settings;
    const getScopeRoot = deps.getScopeRoot;
    const scopeRootOf = typeof deps.scopeRootOf === 'function' ? deps.scopeRootOf : null;
    const currentScopeOf = deps.currentScopeOf;
    const persistSessions = deps.persistSessions;
    const renderMessages = deps.renderMessages;
    const renderPendingApprovalPlaceholder = deps.renderPendingApprovalPlaceholder;
    const renderMessageQueue = deps.renderMessageQueue;
    // 宿主 ctx 转发（与原宿主同名同形）
    const addCommandApprovalRule = deps.addCommandApprovalRule;
    const approvalTraceNote = deps.approvalTraceNote;
    const setDismissedPlanApproval = deps.setDismissedPlanApproval;
    const submitText = deps.submitText;
    const toolArgsSummary = deps.toolArgsSummary;
    const updateComposerTakeover = deps.updateComposerTakeover;
    const updateScopeUI = deps.updateScopeUI;
    const notifyFailure = (...args: any[]) => (typeof deps.notifyFailure === 'function' ? deps.notifyFailure(...args) : undefined);

    let widgetSaveSeq = 0;
    async function saveWidgetAs(payload: any) {
        if (payload.diagramExport) return saveDiagramExport(backend, payload.diagramExport, flash, payload.valid);
        const root = payload.workspace ?? getScopeRoot();
        const checkOwner = () => {
            // 归属只认卡片自己带的 valid()（它校验：会话仍是当前会话、会话根没变）。
            // 不再拿窗口「当前工作区」对照：多工作区/切换工作区后会话根 ≠ 窗口根是常态，
            // 卡片属于会话的根，窗口视图切换不该让它作废。
            if (payload.valid && !payload.valid()) throw new Error('卡片或来源工作区已切换');
        };
        checkOwner();
        if (!root) {
            flash('没有打开的工作区，无法另存为', true);
            return;
        }
        if (!backend || !backend.AIEnsureDir || !backend.SaveFileChecked) {
            flash('当前环境不支持另存为', true);
            return;
        }
        const dir = await workspaceDataSubPath(backend, root, 'answers');
        const suffix = globalThis.crypto?.randomUUID?.() || (++widgetSaveSeq).toString(36);
        const path = dir + '/card-' + Date.now().toString(36) + '-' + suffix + '.' + (payload.ext || 'html');
        await backend.AIEnsureDir(dir);
        checkOwner();
        const result = await backend.SaveFileChecked(path, payload.content || '', '\n', false, 'utf-8', '');
        if (result?.conflict || result?.ok === false) throw new Error('目标文件已变化，未写入');
        flash('已保存：' + path);
        // 保存本地后直接在标签页打开落盘文件（打开失败由 openTargets 内部 flash 提示，不影响保存结果）
        if (openTargets) {
            try { await openTargets([{path}]); } catch { /* 打开失败已由 openTargets 内部提示 */ }
        }
    }

    function renderCommandApprovalBody(container: any, message: any, approval: any) {
        if (approval.state === 'pending') {
            renderPendingApprovalPlaceholder(container, approval);
            return;
        }
        const meta = document.createElement('div');
        meta.className = 'ai-approval-meta';
        const label = document.createElement('span');
        label.className = 'ai-approval-path';
        // 显式指定了 shell 时如实标出来：审批的人要知道这条命令是在 bash 还是 PowerShell 里跑
        label.textContent = approval.shell ? '终端命令 · ' + approval.shell : '终端命令';
        meta.appendChild(label);
        if (approval.cwd) {
            const cwd = document.createElement('span');
            cwd.className = 'ai-command-cwd';
            cwd.textContent = approval.cwd;
            cwd.dataset.tip = approval.cwd;
            meta.appendChild(cwd);
        }
        container.appendChild(meta);
        const line = document.createElement('pre');
        line.className = 'ai-command-line';
        line.textContent = approval.command;
        container.appendChild(line);
        if (approval.state === 'pending') {
            const actions = document.createElement('div');
            actions.className = 'ai-approval-actions';
            const deny = Button({label: '放弃'});
            deny.dataset.aiApprove = 'deny';
            const apply = Button({label: '执行', variant: 'primary'});
            apply.dataset.aiApprove = 'apply';
            actions.append(deny, apply);
            container.appendChild(actions);
            return;
        }
        const result = document.createElement('div');
        result.className = 'ai-approval-result ' + approval.state;
        result.textContent = approval.state === 'approved'
            ? (message.interrupted
                ? '命令已中断'
                : (toolIsLive(message) ? '正在执行命令…' : '命令已执行' + approvalTraceNote(approval)))
            : approval.state === 'denied'
                ? '已放弃，命令未执行'
                : (approval.state === 'failed'
                    ? ('执行失败：' + (approval.error || '无法执行命令'))
                    : '审批已取消');
        container.appendChild(result);
        if (message.content) {
            const output = document.createElement('div');
            output.className = 'ai-approval-output';
            output.textContent = message.content;
            container.appendChild(output);
        }
    }

    function renderWorktreeApprovalBody(container: any, message: any, approval: any) {
        if (approval.state === 'pending') {
            renderPendingApprovalPlaceholder(container, approval);
            return;
        }
        const discard = approval.action === 'discard';
        const target = approval.relPath || approval.name || '';
        const result = document.createElement('div');
        result.className = 'ai-approval-result ' + approval.state;
        result.textContent = approval.state === 'approved'
            ? (toolIsLive(message)
                ? (discard ? '正在丢弃隔离工作区…' : '正在创建隔离工作区…')
                : (discard ? '已丢弃 ' + target : '已创建隔离工作区') + approvalTraceNote(approval))
            : approval.state === 'denied'
                ? (discard ? '已保留隔离工作区' : '已取消创建隔离工作区')
                : (approval.state === 'failed'
                    ? ((discard ? '丢弃失败：' : '创建失败：') + (approval.error || ''))
                    : '操作已取消');
        container.appendChild(result);
        if (message.content) {
            const output = document.createElement('div');
            output.className = 'ai-approval-output';
            output.textContent = message.content;
            container.appendChild(output);
        }
    }

    function renderActionApprovalBody(container: any, message: any, approval: any) {
        if (approval.state === 'pending') {
            renderPendingApprovalPlaceholder(container, approval);
            return;
        }
        const desktop = approval.actionName === 'desktop_application';
        const what = desktop ? ('桌面操作 · ' + (approval.target || '应用')) : approval.actionTitle || '操作';
        const result = document.createElement('div');
        result.className = 'ai-approval-result ' + approval.state;
        result.textContent = approval.state === 'approved'
            ? (toolIsLive(message) ? '正在执行：' + what + '…' : '已批准：' + what + approvalTraceNote(approval))
            : approval.state === 'denied'
                ? '已拒绝：' + what
                : (approval.state === 'failed'
                    ? '执行失败：' + (approval.error || what)
                    : '操作已取消：' + what);
        if (desktop && (approval.state === 'approved' || approval.state === 'failed')) {
            const note = desktopApprovalNote(approval.desktopStatus, approval.remember === 'desktop-app');
            if (note) {
                result.textContent = what + ' · ' + note;
                if (approval.desktopStatus && approval.desktopStatus !== 'saved') result.className = 'ai-approval-result failed';
            }
        }
        container.appendChild(result);
        if (message.name === 'read_reference' && approval.state === 'approved' && !toolIsLive(message) && !message.interrupted) {
            const text = document.createElement('div');
            text.className = 'ai-cmd-output';
            text.textContent = message.content || '';
            container.appendChild(text);
        }
    }

    function renderEnvAskBody(container: any, message: any, envAsk: any) {
        const meta = document.createElement('div');
        meta.className = 'ai-approval-meta';
        const name = document.createElement('span');
        name.className = 'ai-approval-path env-ask-name';
        name.textContent = envAsk.name;
        meta.appendChild(name);
        if (envAsk.description) {
            const desc = document.createElement('span');
            desc.className = 'ai-approval-stat env-ask-desc';
            desc.textContent = envAsk.description;
            meta.appendChild(desc);
        }
        container.appendChild(meta);

        if (envAsk.state === 'pending') {
            // 输入区已改为 composer 接管（renderEnvAskTakeover），消息流只留占位提示。
            const wait = document.createElement('div');
            wait.className = 'ai-approval-result pending';
            wait.textContent = '等待用户在下方输入区填写变量值…';
            container.appendChild(wait);
        } else {
            const result = document.createElement('div');
            result.className = 'ai-approval-result ' + envAsk.state;
            result.textContent = envAsk.state === 'approved'
                ? (toolIsLive(message) ? '正在创建变量…' : '已创建环境变量 ' + envAsk.name)
                : envAsk.state === 'failed'
                    ? '创建失败：' + (message.content || '保存失败')
                    : '已取消，未创建变量';
            container.appendChild(result);
            if (message.content) {
                const output = document.createElement('div');
                output.className = 'ai-approval-output';
                output.textContent = message.content;
                container.appendChild(output);
            }
        }
    }

    function askStateLabel(ask: any) {
        // 非阻塞提问的两个结局换个说法：用户点的是「不回答」不是「跳过」，
        // cancelled 是模型自己撤回的（用户从「待处理」弹层关掉的记 source=user，显示为已关闭）。
        if (ask && ask.async === true) {
            if (ask.state === 'skipped') return '已拒答';
            if (ask.state === 'cancelled') return ask.source === 'user' ? '已关闭' : '已撤回';
        }
        return ({
            pending: '等待回答',
            answered: '已回答',
            skipped: '已跳过',
            timeout: '已超时',
            timeout_abort: '超时停止',
            cancelled: '已取消',
            expired: '已过期',
        } as Record<string, string>)[ask.state] || ask.state;
    }

    function askResultText(ask: any) {
        if (ask.async === true && ask.state === 'skipped') return '用户选择不回答';
        if (ask.async === true && ask.state === 'cancelled') {
            return ask.source === 'user' ? '用户已关闭这个问题' : 'AI 已撤回这个问题';
        }
        if (ask.state === 'timeout' && ask.source === 'timeout_recommended') return '超时未回答，已自动采用推荐项';
        if (ask.state === 'timeout') return '超时未回答，已交给 AI 决定并继续';
        if (ask.state === 'timeout_abort') return '超时未回答，已停止本轮';
        if (ask.state === 'cancelled') return '问题已取消';
        if (ask.state === 'skipped') return '用户跳过了回答';
        if (ask.state === 'expired') return '应用重启，这个问题没收到回答';
        return '';
    }

    function toolMeta(name: any, approval?: any) {
        // 插件工具（plugin__<pluginId>__<toolName>）：卡头显示「插件 · 工具短名」，
        // 不把完整命名空间摊在卡头上；来源由审批卡与目录另行标注。
        if (typeof name === 'string' && name.startsWith('plugin__')) {
            const rest = name.slice('plugin__'.length);
            const idx = rest.indexOf('__');
            const shortName = idx > 0 ? rest.slice(idx + 2) : rest;
            return {verb: '插件 · ' + (shortName || name), icon: 'download'};
        }
        switch (name) {
            case 'read_file': return {verb: '读取', icon: 'eye'};
            case 'read_reference': return {verb: '读取引用', icon: 'eye'};
            case 'code_outline': return {verb: '代码大纲', icon: 'list'};
            case 'read_image': return {verb: '看图', icon: 'image'};
            case 'read_video': return {verb: '看视频', icon: 'play'};
            case 'list_dir': return {verb: '列目录', icon: 'folder'};
            case 'search_text': return {verb: '搜索', icon: 'search'};
            case 'glob': return {verb: '找文件', icon: 'folder'};
            case 'web_search': return {verb: '联网搜索', icon: 'web-search'};
            case 'web_fetch': return {verb: '读取网页', icon: 'globe'};
            case 'generate_image': return {verb: '生成图片', icon: 'image'};
            case 'generate_video': return {verb: '生成视频', icon: 'image'};
            case 'check_gen': return {verb: '查询生成', icon: 'refresh'};
            case 'ocr': return {verb: '文字识别', icon: 'scan'};
            case 'translate_text': return {verb: '翻译', icon: 'globe'};
            case 'text_to_speech': return {verb: '语音合成', icon: 'speaker'};
            case 'transcribe_audio': return {verb: '语音识别', icon: 'microphone'};
            case 'write_file': return {verb: (approval && approval.newFile) ? '新建' : '写入', icon: 'save'};
            case 'edit_file': return {verb: '编辑', icon: 'rename'};
            case 'delete_path': return {verb: '删除', icon: 'trash'};
            case 'propose_patch': return {verb: '补丁', icon: 'save'};
            case 'worktree_manage': return {verb: '隔离工作区', icon: 'folder'};
            case 'run_command': return {verb: '终端', icon: 'terminal'};
            case 'background_command': return {verb: '后台命令', icon: 'terminal'};
            case 'check_command': return {verb: '查询作业', icon: 'refresh'};
            case 'stop_command': return {verb: '停止作业', icon: 'close'};
            case 'terminal': return {verb: '终端读写', icon: 'terminal'};
            case 'schedule_create': return {verb: '创建定时任务', icon: 'clock'};
            case 'schedule_list': return {verb: '定时任务列表', icon: 'clock'};
            case 'timer_list': return {verb: '计时器读数', icon: 'clock'};
            case 'start_timer': return {verb: '开始计时', icon: 'clock'};
            case 'stop_timer': return {verb: '停止计时', icon: 'clock'};
            case 'reminder_list': return {verb: '提醒列表', icon: 'bell'};
            case 'reminder_add': return {verb: '加提醒', icon: 'bell'};
            case 'reminder_update': return {verb: '改提醒', icon: 'bell'};
            case 'reminder_remove': return {verb: '删提醒', icon: 'trash'};
            case 'schedule_delete': return {verb: '删除定时任务', icon: 'trash'};
            case 'schedule_toggle': return {verb: '启停定时任务', icon: 'refresh'};
            case 'spawn_agent': return {verb: '子代理', icon: 'agents'};
            case 'agent_send': return {verb: '通知子代理', icon: 'agents'};
            case 'agent_tree': return {verb: '查看团队树', icon: 'agents'};
            case 'agent_stop': return {verb: '停止子代理', icon: 'close'};
            case 'agent_compact': return {verb: '压缩子代理', icon: 'eraser'};
            case 'wait_agent': return {verb: '等待事件', icon: 'agents'};
            case 'memory_list': return {verb: '记忆目录', icon: 'book'};
            case 'memory_read': return {verb: '读取记忆', icon: 'book-open'};
            case 'memory_write': return {verb: '写入记忆', icon: 'book-plus'};
            case 'write_worklog': return {verb: '记工作日志', icon: 'book-plus'};
            case 'session_history': return {verb: '查历史', icon: 'history'};
            case 'session_search': return {verb: '搜会话', icon: 'search'};
            case 'session_read': return {verb: '读会话', icon: 'sidechat'};
            case 'session_list': return {verb: '会话列表', icon: 'list'};
            case 'session_send': return {verb: '会话投递', icon: 'sidechat'};
            case 'preference_list': return {verb: '偏好列表', icon: 'bookmark'};
            case 'preference_write': return {verb: '记录偏好', icon: 'bookmark-plus'};
            case 'preference_remove': return {verb: '删除偏好', icon: 'trash'};
            case 'skill_use': return {verb: '技能', icon: 'star'};
            case 'skill_list': return {verb: '技能目录', icon: 'book'};
            case 'query_app_action': return {verb: '查动作', icon: 'search'};
            case 'cognition_read': return {verb: '读认知索引', icon: 'scan'};
            case 'cognition_edit': return {verb: '维护认知索引', icon: 'book-plus'};
            case 'cognition_status': return {verb: '索引治理报告', icon: 'chart'};
            case 'plan_mode': return {verb: '计划模式', icon: 'compass'};
            case 'submit_plan': return {verb: '提交计划', icon: 'compass'};
            case 'submit_goal_completion': return {verb: '目标完成', icon: 'compass'};
            case 'consult_advisor': return {verb: '咨询顾问', icon: 'compass'};
            case 'ask_user': return {verb: '提问', icon: 'info'};
            case 'ask_user_async': return {verb: '提问', icon: 'question'};
            case 'app_control': return {verb: '应用操作', icon: 'gear'};
            case 'windows_control_mode': return {verb: '桌面控制', icon: 'cursor'};
            case 'work_tools': return {verb: '工作工具', icon: 'toolbox'};
            case 'todo_write': return {verb: '任务', icon: 'check'};
            case 'notify_send': return {verb: '消息', icon: 'bell'};
            case 'env_list': return {verb: '环境变量', icon: 'shield'};
            case 'env_create': return {verb: '新建变量', icon: 'shield-plus'};
            case 'browser_navigate': return {verb: '打开网页', icon: 'browser'};
            case 'browser_back': return {verb: '后退', icon: 'back'};
            case 'browser_forward': return {verb: '前进', icon: 'forward'};
            case 'browser_reload': return {verb: '刷新页面', icon: 'refresh'};
            case 'browser_batch': return {verb: '浏览器批量操作', icon: 'browser'};
            case 'browser_snapshot': return {verb: '页面快照', icon: 'doc'};
            case 'browser_screenshot': return {verb: '截图', icon: 'camera'};
            case 'browser_click': return {verb: '点击', icon: 'cursor'};
            case 'browser_type': return {verb: '输入', icon: 'keyboard'};
            case 'browser_press_key': return {verb: '按键', icon: 'keycap'};
            case 'browser_wait': return {verb: '等待条件', icon: 'clock'};
            case 'browser_scroll': return {verb: '滚动页面', icon: 'chevron-down'};
            case 'browser_hover': return {verb: '悬停', icon: 'eye'};
            case 'browser_select': return {verb: '选择选项', icon: 'check'};
            case 'browser_resize': return {verb: '调整视口', icon: 'maximize'};
            case 'browser_evaluate': return {verb: '执行脚本', icon: 'code'};
            case 'browser_close': return {verb: '关闭页面', icon: 'close'};
            case 'hidden_browser_read': return {verb: '后台读页', icon: 'eye'};
            default: return {verb: name || '工具', icon: 'doc'};
        }
    }

    // ===== 工具主标签与文件动词 =====
    function toolPrimary(message: any) {
        const args = parseJson(message.arguments, {}) || {};
        if(message.transcriptOnly){
            const hasTarget = ['search_text','web_search'].includes(message.name) ? args.query : args.path;
            if(!hasTarget) return {primary:'未保留参数',dir:'',remote:true};
        }
        const path = aiTextOf(args.path).trim();
        const base = path ? path.replace(/^.*[\\/]/, '') : '';
        const dir = base && path.length > base.length ? path.slice(0, path.length - base.length).replace(/[\\/]+$/, '') : '';
        switch (message.name) {
            case 'read_reference':
                return {primary: args.view === 'content' ? '只读内容' : '类别与状态', dir: ''};
            case 'read_file': {
                // 按行读取（startLine/endLine）时卡头补行范围徽标，否则看不出读的是哪段
                const startLine = Math.round(Number(args.startLine));
                const hasLines = Number.isFinite(startLine) && startLine > 0;
                let range = '';
                if (hasLines) {
                    const endLine = Math.round(Number(args.endLine));
                    range = Number.isFinite(endLine) && endLine > 0
                        ? startLine + '–' + endLine
                        : startLine + '–';
                }
                return {primary: base || path || '—', dir, range};
            }
            case 'write_file': case 'edit_file':
                return {primary: base || path || '—', dir};
            case 'read_image':
                // 网图（read_image 传 URL）：卡头显示「域名 + 路径」，且不做本地文件链接
                if (/^https?:\/\//i.test(path)) {
                    return {primary: path.replace(/^https?:\/\//i, '').replace(/[?#].*$/, ''), dir: '', remote: true};
                }
                return {primary: base || path || '—', dir};
            case 'list_dir':
                return {primary: aiTextOf(args.path).trim() || '.', dir: ''};
            case 'search_text':
                return {primary: aiTextOf(args.query).trim() || '—', dir: aiTextOf(args.path).trim()};
            case 'web_search':
                return {primary: aiTextOf(args.query).trim() || '—', dir: ''};
            case 'web_fetch':
                return {primary: aiTextOf(args.url).trim() || '—', dir: ''};
            case 'generate_image': case 'generate_video':
                return {primary: aiTextOf(args.prompt).trim().slice(0, 60) || '—', dir: ''};
            case 'ocr': case 'transcribe_audio':
                return {primary: base || path || '—', dir};
            case 'text_to_speech':
                return {primary: aiTextOf(args.text).trim().replace(/\s+/g, ' ').slice(0, 60) || '—', dir: ''};
            case 'check_gen':
                return {primary: aiTextOf(args.jobId).trim() || '—', dir: ''};
            case 'browser_navigate':
                return {primary: aiTextOf(args.url).trim() || '—', dir: ''};
            case 'hidden_browser_read':
                return {primary: aiTextOf(args.url).trim() || '—', dir: ''};
            case 'browser_batch': return {primary: (Array.isArray(args.steps) ? args.steps.length : 0) + ' 步 · 依次执行', dir: ''};
            case 'browser_click': case 'browser_type':
                return {primary: aiTextOf(args.selector).trim() || (aiTextOf(args.text).trim() ? '「' + aiTextOf(args.text).trim().slice(0, 40) + '」' : '—'), dir: ''};
            case 'browser_hover': case 'browser_select':
                return {primary: aiTextOf(args.selector).trim() || '—', dir: ''};
            case 'browser_wait': {
                const cond = [aiTextOf(args.selector).trim(), aiTextOf(args.text).trim(), aiTextOf(args.url).trim()].filter(Boolean);
                return {primary: cond.length ? cond.join(' + ').slice(0, 60) : '—', dir: ''};
            }
            case 'browser_scroll': {
                const target = aiTextOf(args.selector).trim() || (args.byPx !== undefined && args.byPx !== null ? String(args.byPx) + 'px' : '') || aiTextOf(args.position).trim();
                return {primary: target ? target.slice(0, 60) : '—', dir: ''};
            }
            case 'browser_press_key':
                return {primary: aiTextOf(args.key).trim() || '—', dir: ''};
            case 'browser_resize':
                return {primary: (Math.round(Number(args.width)) || '?') + '×' + (Math.round(Number(args.height)) || '?'), dir: ''};
            case 'browser_evaluate':
                return {primary: aiTextOf(args.script).trim().replace(/\s+/g, ' ').slice(0, 80) || '—', dir: ''};
            case 'browser_back': case 'browser_forward': case 'browser_reload':
            case 'browser_snapshot': case 'browser_screenshot': case 'browser_close':
                return {primary: '', dir: ''};
            case 'plan_mode':
                return {primary: args.enabled === false ? '退出' : '进入', dir: ''};
            case 'work_tools': {
                const workAction = aiTextOf(args.action).trim();
                return {primary: workAction === 'exit' ? '收回' : workAction === 'status' ? '状态' : '进入', dir: ''};
            }
            case 'submit_goal_completion':
                return {primary: aiTextOf(args.summary).trim().slice(0, 60) || '完成目标', dir: ''};
            case 'submit_plan':
                // 计划正文很长，卡头只显示标题（缺省「计划文档」），绝不把 plan 参数塞进摘要
                return {primary: aiTextOf(args.title).trim().slice(0, 60) || '计划文档', dir: ''};
            case 'run_command':
                return {primary: aiTextOf(args.command).trim().replace(/\s+/g, ' '), dir: ''};
            case 'background_command':
                return {primary: aiTextOf(args.command).trim().replace(/\s+/g, ' '), dir: ''};
            case 'check_command': case 'stop_command':
                return {primary: aiTextOf(args.jobId).trim() || '—', dir: ''};
            case 'schedule_create':
                return {primary: aiTextOf(args.name).trim() || aiTextOf(args.prompt).trim().slice(0, 40) || '—', dir: ''};
            case 'schedule_list':
                return {primary: '定时任务', dir: ''};
            case 'timer_list':
                return {primary: '计时器', dir: ''};
            case 'schedule_delete': case 'schedule_toggle':
                return {primary: aiTextOf(args.id).trim() || '—', dir: ''};
            case 'spawn_agent':
                return {primary: aiTextOf(args.name).trim() || '—', dir: ''};
            case 'memory_read': case 'memory_write':
                return {primary: aiTextOf(args.name).trim() || '—', dir: ''};
            case 'memory_list':
                return {primary: '记忆目录', dir: ''};
            // 等待 / 协作 / 会话类：卡头只给「做什么、等多久、对谁」，不把参数 JSON 原样摆出来
            case 'wait_agent': {
                const sec = Math.round(Number(args.timeoutSec) || 0);
                return {primary: sec > 0 ? '最多 ' + Math.max(1, Math.round(sec / 60)) + ' 分钟' : '等待新消息', dir: ''};
            }
            case 'agent_send': case 'agent_stop': case 'agent_compact':
                return {primary: aiTextOf(args.agentId).trim() || '子代理', dir: ''};
            case 'agent_tree':
                return {primary: '', dir: ''};
            case 'notify_send':
                return {primary: aiTextOf(args.title).trim().slice(0, 60), dir: ''};
            case 'session_search': case 'session_history':
                return {primary: aiTextOf(args.query).trim().slice(0, 60), dir: ''};
            case 'session_read':
                return {primary: aiTextOf(args.id).trim(), dir: ''};
            case 'session_send':
                return {primary: '会话投递', dir: ''};
            case 'session_list':
                return {primary: '', dir: ''};
            case 'start_timer':
                return {primary: aiTextOf(args.label).trim().slice(0, 40), dir: ''};
            case 'stop_timer':
                return {primary: aiTextOf(args.id).trim(), dir: ''};
            case 'reminder_add': case 'reminder_update': case 'reminder_remove':
                return {primary: aiTextOf(args.title || args.id).trim().slice(0, 60), dir: ''};
            case 'reminder_list': case 'env_list':
                return {primary: '', dir: ''};
            case 'env_create':
                return {primary: aiTextOf(args.name).trim(), dir: ''};
            case 'preference_write': case 'preference_remove':
                return {primary: aiTextOf(args.text || args.id).trim().slice(0, 80) || '—', dir: ''};
            case 'preference_list':
                return {primary: '用户偏好', dir: ''};
            case 'skill_use':
                return {primary: aiTextOf(args.name).trim() || '—', dir: ''};
            case 'app_control':
                return {primary: aiTextOf(args.action).trim() || '—', dir: ''};
            case 'query_app_action':
                return {primary: aiTextOf(args.query).trim() || (args.group ? '域：' + aiTextOf(args.group).trim() : '—'), dir: ''};
            case 'consult_advisor':
                return {primary: aiTextOf(message.advisorName).trim().replace(/\s+/g, ' ').slice(0, 80), dir: ''};
            case 'ask_user': case 'ask_user_async': case 'todo_write':
                return {primary: '', dir: ''};
            default:
                return {primary: toolArgsSummary(message.arguments), dir: ''};
        }
    }

    // ===== 工具消息渲染 =====
    function toolFileVerb(message: any) {
        return message.name === 'read_file' || message.name === 'read_image' ||
            message.name === 'write_file' || message.name === 'edit_file';
    }

    function renderDiffInto(container: any, approval: any) {
        if (!approval.diff || !approval.diff.length) return;
        const diff = document.createElement('div');
        diff.className = 'ai-diff';
        // 行号列宽随最大行号位数走（style.css 以 max(22px, var(--ai-diff-no-w)) 消费）：
        // 固定 22px 只装得下 3 位数，四位数行号会被继承的 overflow-wrap: anywhere
        // 从数字中间断行（3091 → 309/1 两行）
        diff.style.setProperty('--ai-diff-no-w', diffNoDigits(approval.diff) + 'ch');
        let oldLine = 1;
        let newLine = 1;
        for (const line of approval.diff) {
            if (line.t === '…') {
                const gap = document.createElement('div');
                gap.className = 'ai-diff-line gap';
                gap.innerHTML = iconSvg('more', 12);
                diff.appendChild(gap);
                continue;
            }
            const row = document.createElement('div');
            row.className = 'ai-diff-line ' + (line.t === '+' ? 'add' : (line.t === '-' ? 'del' : 'ctx'));
            const no = document.createElement('span');
            no.className = 'ai-diff-no';
            if (line.t === '-') {
                if (line.oldLine > 0) oldLine = line.oldLine;
                no.textContent = String(oldLine);
                oldLine++;
            } else {
                if (line.newLine > 0) newLine = line.newLine;
                no.textContent = String(newLine);
                newLine++;
            }
            const sign = document.createElement('span');
            sign.className = 'ai-diff-sign';
            sign.textContent = line.t === '+' ? '+' : (line.t === '-' ? '−' : ' ');
            const text = document.createElement('span');
            text.className = 'ai-diff-text';
            text.textContent = line.text || ' ';
            row.append(no, sign, text);
            diff.appendChild(row);
        }
        container.appendChild(diff);
    }

    function renderReadLinesInto(container: any, text: any) {
        const box = document.createElement('div');
        box.className = 'ai-read-body';
        const lines = String(text == null ? '' : text).split('\n');
        // 行号列宽随最大行号位数走（同 diff 的 --ai-diff-no-w）：固定 22px 装不下四位数行号
        let maxNoWidth = 0;
        for (const line of lines) {
            const m = line.match(/^(\s*\d+)\t/);
            if (m) maxNoWidth = Math.max(maxNoWidth, m[1].length);
        }
        if (maxNoWidth) box.style.setProperty('--ai-read-no-w', maxNoWidth + 'ch');
        for (const line of lines) {
            const m = line.match(/^(\s*\d+)\t(.*)$/);
            const row = document.createElement('div');
            row.className = 'ai-read-line';
            if (m) {
                const no = document.createElement('span');
                no.className = 'ai-read-no';
                no.textContent = m[1];
                const code = document.createElement('span');
                code.className = 'ai-read-text';
                code.textContent = m[2] || ' ';
                row.append(no, code);
            } else {
                // 截断提示 / 空行区间 / 其他非代码行：整行弱化显示
                const note = document.createElement('span');
                note.className = 'ai-read-note';
                note.textContent = line || ' ';
                row.appendChild(note);
            }
            box.appendChild(row);
        }
        container.appendChild(box);
    }

    function codeBlockLanguage(block: any) {
        const code = block.querySelector('code');
        const cls = (code && code.className ? code.className : '') + ' ' + (block.className || '');
        const m = cls.match(/language-([A-Za-z0-9_+.#-]+)/);
        return m ? m[1].toLowerCase() : '';
    }

    function setTextIfChanged(el: any, text: any) {
        if (el && el.textContent !== text) el.textContent = text;
    }

    async function acceptPlan(session: any, grantItems: any, opts: any) {
        // 注意：ai-panel 的包装层在调用前已落盘并把 activePlan 置为 approved，
        // 所以这里不能再用 status==='pending' 做守卫（否则批准永远静默失败）。
        // 也不做 streamOf 守卫：包装层已 stopGeneration，残余流由 submitText 的排队机制兜底。
        if (!session || !session.activePlan || !session.planMode) return;
        if (currentScopeOf(session) === 'read') {
            flash('当前为「只读访问」，执行阶段无法修改文件', true);
            return;
        }
        // 勾选「在隔离区中执行」时隔离区已由包装层在落盘前建好（见 ai-panel 的 acceptPlan），
        // 这里只负责按勾选生成差异化的批准指令。
        const inWorktree = !!(opts && opts.inWorktree);
        // 命令规则的 cwd 按会话根（批次 B）：它会写进会话命令规则，根错了规则就永远不命中；
        // 会话无根时才回落窗口根。
        const cwd = (scopeRootOf ? scopeRootOf(session) : '') || getScopeRoot() || '';
        if (Array.isArray(grantItems) && cwd) {
            for (const item of grantItems) {
                if (!item || item.dangerous) continue;
                if (item.mode === 'family' && item.signature) {
                    addCommandApprovalRule(session, {mode: 'family', signature: item.signature, cwd});
                } else if (item.mode === 'exact' && item.command) {
                    addCommandApprovalRule(session, {mode: 'exact', command: item.command, cwd});
                }
            }
        }
        // 聊天会话执行已批准的计划属于工作：工作面随批准一并开启，否则模型拿到计划却没有改文件的工具。
        const workToolsBefore = session.workTools === true;
        if (isChatSession(session)) session.workTools = true;
        session.planMode = false;
        setDismissedPlanApproval('',session.id);
        persistSessions();
        updateScopeUI();
        updateComposerTakeover(true);
        renderMessageQueue();
        renderMessages(true);
        // 这条指令是应用代用户按「执行计划」发出的，不是用户手打的——按应用消息卡片展示，
        // 别渲染成用户胶囊（rest 走 detectAppMessage 的同一前缀，历史会话也能认回来）。
        // 勾选隔离区时指令明确告知「隔离区已建好、路径在哪、改动只写隔离区」——否则模型可能
        // 按主根习惯动手，绕过隔离写闸；不勾选时维持原指令（旧会话 detectAppMessage 前缀不变）。
        const ok = await submitText(planApprovalInstruction(inWorktree, session), null, {
            app: {kind: 'plan', label: '计划已批准'},
        });
        if (!ok) {
            session.planMode = true;
            session.workTools = workToolsBefore;
            persistSessions();
            updateScopeUI();
            updateComposerTakeover(true);
            renderMessages(true);
        }
    }


    return {
        saveWidgetAs,
        renderCommandApprovalBody,
        renderWorktreeApprovalBody,
        renderActionApprovalBody,
        renderEnvAskBody,
        askStateLabel,
        askResultText,
        toolMeta,
        toolPrimary,
        toolFileVerb,
        renderDiffInto,
        renderReadLinesInto,
        codeBlockLanguage,
        setTextIfChanged,
        acceptPlan,
    };
}

// 工具卡「仍在运行」的唯一判定。`interrupted` 是终止态的最高优先级标记：停止时先落它，
// 而 status 可能被迟到回来的审批 / 分类器回调改回 running（executeTool 里的早期放行路径），
// 于是出现「头部已停止、正文写正在执行命令…、spinner 一直转」的自相矛盾卡片。
// 头部状态（toolStateText）本来就先看 interrupted，渲染其余部分必须同一口径。
// 导出供 ai-tool-cards.test.ts 防回归。
export function toolIsLive(message: any) {
    if (!message || message.interrupted) return false;
    return message.status === 'running';
}

// 计划批准指令（纯函数，便于测试）：应用代用户按「执行计划」发出的固定指令。
// 不勾隔离区时维持旧文案（detectAppMessage 靠「计划已批准，请立即按」前缀认回历史会话）；
// 勾选隔离区时明确告知「隔离区已建好、改动只写隔离区、完成后 export 回灌」，否则模型
// 会按主根习惯动手，绕过隔离写闸（主根只读）。两种文案都以「计划已批准，请立即按」开头。
export function planApprovalInstruction(inWorktree: any, session: any) {
    const base = '计划已批准，请立即按你通过 submit_plan 提交的计划开始执行，不要重复计划内容。' +
        '计划模式已随批准自动退出，不要再调用 plan_mode。';
    if (!inWorktree) return base;
    const wt = (session && session.worktree) || null;
    const name = (wt && wt.name) || '';
    // 隔离区的真实位置：外置模式（工作区数据存应用数据目录）下隔离区不在主根里，
    // 相对写法会落到主根——那时提示必须给绝对路径。
    const prefix = (wt && wt.path)
        ? worktreeModelPrefix(wt, (session && session.workspace) || '') + '/'
        : (name ? '.cadt/worktree/' + name + '/' : '.cadt/worktree/<slug>/');
    const hint = (wt && wt.path) ? isolationPrefixHint(prefix.replace(/\/$/, '')) : '（相对范围根）';
    return base + '\n\n' +
        '本次已按你的选择先创建隔离工作区：所有文件改动写到 ' + prefix + hint + '，不要改主根同名文件；' +
        '隔离期间主根只读，回灌只能在完成后经 worktree_manage(action=export) 生成补丁交用户审阅。' +
        'run_command / background_command 未显式传 cwd 时默认在隔离区里执行。';
}
