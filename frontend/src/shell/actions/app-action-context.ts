// app-action-context.js：app_control 动作执行的「前置解析」域——从 main.js 拆出（超线治理第 3 批）。
//
// 职责：把 app_control 工具收到的参数（文档 ref / DOM 选择器 / 群聊 query / 插件名…）
// 解析成 runAppAction 能直接用的对象或文本。全是「读 + 整形」，不写任何应用状态。
//
// 为什么单独成域：runAppAction 本身（main.js 的 1000+ 行分发枢纽）是组合根，四方对账
// 覆盖全文件、不能拆；但它前面这 340 行是**无状态的纯解析**，与编排无关，拆出去零风险。
//
// ── deps 契约 ──────────────────────────────────────────────
// 一律传**函数**（`docs: () => docs`），不是 getter 属性（`get docs() { return docs }`）。
// 模块内部统一写 `deps.docs()`。传 getter 会让 deps.docs 直接是值，`deps.docs()` 变成
// 「对象当函数调」→ TypeError，启动即崩——而 npm test / typecheck / node --check 全绿，
// 因为它们谁都没真正执行过这些函数（见 main-file-size-guard 的运行时冒烟）。
// 这些状态（docs / file / aiPanel / aiGroupRuntime / backend）在模块构造之后才赋值，
// findDocByPath 更定义在 main.js 更下方；传函数延迟求值才不踩 TDZ、不拍快照。
import {tabKindOf} from '../../core/tab-kinds.ts';
import {listModelOptions} from '../../ai/agent/ai-agent-model.ts';

// ===== 动作清单（tool-action-registry P2 迁家）=====
// 错误提示与可用性提示列的是它（main.js 经 hostAppActions 引用）；三方对账守卫
// ai-app-actions.test.ts 改读本文件。加动作先在这里登记，再落分发（switch case
// 或 main.js 构造区 appActionRegistry bundle）。
export const APP_ACTIONS = [
    'open_light_window', 'list_light_windows', 'get_light_window', 'focus_light_window', 'switch_light_window_file', 'close_light_window',
    'get_state', 'screenshot', 'open_file', 'open_folder', 'activate_tab', 'close_tab', 'reopen_closed_tab', 'move_tab',
    'set_view', 'goto_line', 'list_bookmarks', 'add_bookmark', 'remove_bookmark', 'clear_bookmarks', 'goto_bookmark',
    'toggle_sidebar', 'set_sidebar_view', 'toggle_terminal', 'set_dock_view', 'toggle_ai_panel',
    'split_open', 'split_editor', 'move_tab_to_group', 'focus_editor_group', 'merge_editor_groups',
    'toggle_fullscreen', 'toggle_always_on_top', 'set_theme', 'open_settings', 'open_app_page', 'set_setting',
    'get_settings_tree', 'set_setting_row',
    'ai_new_session', 'ai_switch_session', 'ai_rename_session', 'ai_set_session_group', 'flash', 'refresh_explorer', 'reveal_in_explorer',
    'type_text', 'press_key', 'click',
    'open_browser_tab', 'close_browser_tab', 'adopt_browser_tab', 'open_memo_panel', 'get_memo', 'add_memo', 'update_memo', 'remove_memo',
    'get_settings', 'get_editor', 'get_content', 'get_git', 'get_ai', 'get_explorer', 'get_plugins', 'get_terminal', 'get_storage',
    'get_session_stats', 'get_usage_stats', 'get_permissions', 'compact_session', 'get_health',
    'get_activity', 'get_patch', 'patch_set_root', 'patch_repreview',
    'get_lifecycle_hooks', 'add_lifecycle_hook', 'update_lifecycle_hook', 'remove_lifecycle_hook',
    'db_list_connections', 'db_save_connection', 'db_delete_connection', 'db_test_connection',
    // 旧名（pre-command 时代）：保留为静默别名——技能表不再下发，历史会话 / 记忆里的调用仍能命中
    'get_pre_commands', 'add_pre_command', 'update_pre_command', 'remove_pre_command',
    'get_agents', 'create_agent', 'create_group', 'get_groups', 'send_group_message',
    // 账号分组（自动轮换）：与群聊分组（create_group / get_groups）不同域
    'get_account_groups', 'create_account_group', 'dissolve_account_group',
    'install_plugin', 'uninstall_plugin',
    'get_external_tools', 'set_external_source', 'delete_external_source', 'set_capability_backends',
    'add_external_preset', 'set_bridge_config', 'set_external_options', 'sync_preset_catalog',
    // 旧名（v2）：静默别名，历史会话 / 记忆里的调用仍能命中
    'get_mcp_servers', 'list_mcp_samples', 'install_mcp_sample', 'set_mcp_server', 'delete_mcp_server',
    'cognition_toggle',
    // 桌面控制授权：执行体在 AI 面板（需要会话上下文与审批卡通道），这里登记以保持动作对账
    'request_desktop_control',
    // 操控内置桌面执行器（开启 / 停止 / 重启 / 状态）：分发走 MCP_CONFIG_ACTIONS
    'desktop_worker',
    // 跨 harness 消息信箱开关：同上，执行体在 AI 面板（要审批卡 + 开关落盘 + 镜像刷新）
    'request_bridge_mailbox',
];

// deps 一律传函数（延迟求值，见文件头踩坑记录）。
type AppActionContextDeps = {
    docs: () => any[];
    file: () => any;
    aiPanel: () => any;
    aiGroupRuntime: () => any;
    backend: () => any;
    currentRoot: () => string;
    findDocByPath: (path: string) => any;
};
// ===== 上下文入口与文档信息 =====
export function createAppActionContext(deps: AppActionContextDeps) {
    function appActionDocInfo(doc: any) {
        if (!doc) return null;
        // id 是标签的稳定唯一标识：文件 doc 由 ++docSeq 生成（数字），虚拟 doc 由创建点传入
        // （如 browser-xxx），DOM 上是 tab.dataset.docId。get_state 的 tabs 与 activate_tab {id}
        // 用它精确定位——多分屏 / 同名文件 / 无 path 的虚拟标签靠 index/path 都可能选错。
        const info: { id: any; name: any; path: string; mode: string; dirty: boolean; format: string; browserUrl?: string; browserTabId?: any } = {
            id: doc.id, name: doc.sideChatMeta?.ownerId ? '侧边会话' : doc.name, path: doc.path || '', mode: doc.mode || '', dirty: !!doc.dirty, format: (doc.format && doc.format.id) || '',
        };
        // 浏览器标签给 AI 一个精确定位线索：name 可能是「新标签页」（无 URL），光靠 name/index
        // 不足以让模型选对要接管的标签。只读增强，文件标签不带这两个字段。
        if (doc.browser) {
            info.browserUrl = doc.browserUrl || '';
            info.browserTabId = doc.id;
        }
        return info;
    }

// ===== 文档与标签定位 =====
    // 浏览器标签定位：id / name / url / index 四选一（与 close_browser_tab 的匹配口径一致），
    // 命中多个时报错而不是随便选一个——接管是不可逆的能力授予，必须精确。
    function appActionFindBrowserDoc(ref: any) {
        const r = ref && typeof ref === 'object' ? ref : {};
        const matches = deps.docs().filter((d: any, index) => {
            if (!d.browser) return false;
            if (r.id != null && d.id === String(r.id)) return true;
            if (r.name != null && d.name === String(r.name)) return true;
            if (r.url != null && d.browserUrl === String(r.url)) return true;
            if (r.index != null && Number.isFinite(Number(r.index)) && index === Number(r.index)) return true;
            return false;
        });
        if (matches.length === 0) throw new Error('未找到浏览器标签页（用 get_state 的 tabs 看 name / browserUrl / browserTabId / index）');
        if (matches.length > 1) throw new Error('多个浏览器标签页匹配，请用 id 精确定位');
        return matches[0];
    }

    // 标签页 → 应用内视图描述（AI 的 workspace_context 用）。没有 path 的标签页（内嵌浏览器 /
    // 快捷便签 / 计划与差异等虚拟文档 / 子代理详情 / 后台终端）不是文件，混进「已打开文件」
    // 会被 aiDisplayPath 在范围根之外判成「（范围外）xxx」——模型会以为工作区外还有同名文件
    // 可读，用户看到的也是这句没头没尾的标注。返回 null 表示这是真文件（有 path）。
    //
    // 视图型虚拟标签页（浏览器 / 终端 / 子代理 …）的 kind 与 label 在 core/tab-kinds.js；
    // 这里只留文本型虚拟标签页（靠 viewKind 区分）的标签。
    const APP_TAB_KIND_LABELS = {
        plan: '计划文档',
        diff: '差异审阅',
        document: '只读文档',
        untitled: '未保存的新文档',
    };

    function appTabViewOf(doc: any) {
        if (!doc || doc.path) return null;
        const name = doc.sideChatMeta?.ownerId ? '侧边会话' : String(doc.name || doc.browserUrl || '').trim();
        // 视图型虚拟标签页：类型名与标签来自 core/tab-kinds.js（单一来源）
        const tabKind = tabKindOf(doc);
        if (tabKind) {
            const base = {kind: tabKind.kind, label: tabKind.label, name};
            // 数据库标签页给 AI 注入比标签标题更丰富的上下文（连接/库/表/类型）。
            // name 已是表名/连接名/键名，desc 不重复它——旧控制台文案会注入成
            // 查询控制台「x」（连接「x」…），同一信息出现两次
            if (doc.dbTableSpec) {
                const t = doc.dbTableSpec;
                return {...base, desc: (t.entry && t.entry.name ? '连接「' + t.entry.name + '」' : '') +
                    (t.db && t.db !== 'main' ? '库 ' + t.db + ' 的' : '') +
                    (t.kind === 'view' ? '视图 ' : '表 ') + t.table};
            }
            if (doc.dbConsoleSpec) {
                const c = doc.dbConsoleSpec;
                // SQL / Redis 控制台共用此标签：SQL 是默认语义不必注，Redis 的命令方言值得点名
                return c.entry && c.entry.kind === 'redis' ? {...base, desc: 'Redis 命令控制台'} : base;
            }
            if (doc.dbRedisKeySpec) {
                const r = doc.dbRedisKeySpec;
                // 键名不重复（name 已带）；库省略口径与表同：Redis db 0 在创建点已归一为 ''
                return {...base, desc: (r.entry && r.entry.name ? '连接「' + r.entry.name + '」' : '') +
                    (r.db ? '库 ' + r.db : '')};
            }
            return base;
        }
        // 文本型虚拟标签页（计划 / 差异 / 只读文档 / 未保存新文档）：靠 viewKind 区分
        const kind = doc.viewKind ? String(doc.viewKind) : 'untitled';
        return {kind, label: (APP_TAB_KIND_LABELS as Record<string, string>)[kind] || '标签页', name};
    }

    type CaretLineCol = { line: number; column: number };
    type CaretOut = {
        cursor: CaretLineCol | null;
        selection?: { start: CaretLineCol; end: CaretLineCol; chars: number; preview: string };
        viewport?: { fromLine: number; toLine: number };
    };
    function appActionDocCaret(doc: any) {
        const out: CaretOut = {cursor: null};
        if (!doc || doc.binary) return out;
        const lineColAt = (text: any, offset: any) => {
            const before = String(text).slice(0, Math.max(0, Math.min(Number(offset) || 0, String(text).length)));
            const lines = before.split('\n');
            return {line: lines.length, column: lines[lines.length - 1].length + 1};
        };
        try {
            const mode = String(doc.mode || '');
            const ace = doc.editor && doc.editor.aceEditor;
            if ((!mode || mode === 'code' || mode === 'split') && ace && ace.getCursorPosition) {
                const pos = ace.getCursorPosition();
                out.cursor = {line: (Number(pos.row) || 0) + 1, column: (Number(pos.column) || 0) + 1};
                if (ace.getSelectionRange && ace.getSelectedText) {
                    const sel = ace.getSelectionRange();
                    const empty = sel.start.row === sel.end.row && sel.start.column === sel.end.column;
                    if (!empty) {
                        const selected = ace.getSelectedText() || '';
                        out.selection = {
                            start: {line: sel.start.row + 1, column: sel.start.column + 1},
                            end: {line: sel.end.row + 1, column: sel.end.column + 1},
                            chars: selected.length,
                            preview: selected.slice(0, 300),
                        };
                    }
                }
                if (ace.renderer && ace.renderer.getFirstVisibleRow && ace.session && ace.session.screenToDocumentRow) {
                    try {
                        const first = ace.renderer.getFirstVisibleRow();
                        const last = ace.renderer.getLastVisibleRow ? ace.renderer.getLastVisibleRow() : first;
                        out.viewport = {
                            fromLine: (Number(ace.session.screenToDocumentRow(first, 0)) || 0) + 1,
                            toLine: (Number(ace.session.screenToDocumentRow(last, 0)) || 0) + 1,
                        };
                    } catch (e) {}
                }
                return out;
            }
            const textarea = doc.pane && doc.pane.querySelector('textarea.jsoneditor-text');
            if ((!mode || mode === 'text') && textarea && typeof textarea.selectionStart === 'number') {
                out.cursor = lineColAt(textarea.value, textarea.selectionEnd);
                if (textarea.selectionEnd > textarea.selectionStart) {
                    const selected = textarea.value.slice(textarea.selectionStart, textarea.selectionEnd);
                    out.selection = {
                        start: lineColAt(textarea.value, textarea.selectionStart),
                        end: lineColAt(textarea.value, textarea.selectionEnd),
                        chars: selected.length,
                        preview: selected.slice(0, 300),
                    };
                }
            }
        } catch (e) {}
        return out;
    }

    function appActionResolveDoc(ref: any) {
        if (ref == null || ref === '') return deps.file();
        // 对象形式 {id}：按 doc.id 精确匹配（文件 doc 是数字 id，虚拟 doc 是字符串 id，
        // String 归一后都能命中）。必须用对象而不能是裸数字——文件 doc 的数字 id 会和
        // 数字 index 撞车：activate_tab {id:2} 要的是 id=2 的标签，不是第 2 个标签。
        if (typeof ref === 'object' && ref.id != null) {
            const id = String(ref.id);
            return deps.docs().find((d: any) => String(d.id) === id) || null;
        }
        if (typeof ref === 'number' && Number.isFinite(ref)) {
            const idx = ref < 0 ? deps.docs().length + ref : ref;
            return deps.docs()[idx] || null;
        }
        const text = String(ref).trim();
        if (!text || text.toLowerCase() === 'active') return deps.file();
        if (/^\d+$/.test(text)) return deps.docs()[Number(text)] || null;
        return deps.findDocByPath(text);
    }

// ===== 交互派发与节点描述 =====
    // click 动作的 DOM 合成：按真实顺序派发 pointer/mouse 事件（不移动系统鼠标）。
    // 合成事件 isTrusted=false、不带用户激活——依赖真实点击校验的行为可能无响应（技能表已注明）。
    function appActionDispatchClick(el: any, x: any, y: any) {
        const Pointer = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
        const screenX = (Number(window.screenX) || 0) + x;
        const screenY = (Number(window.screenY) || 0) + y;
        const base = {bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, screenX, screenY};
        const pointer = (type: any, extra?: any) => new Pointer(type, {...base, button: 0, buttons: 0, detail: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true, ...extra});
        const mouse = (type: any, extra?: any) => new MouseEvent(type, {...base, button: 0, buttons: 0, detail: 0, ...extra});
        el.dispatchEvent(pointer('pointerover'));
        el.dispatchEvent(mouse('mouseover'));
        el.dispatchEvent(pointer('pointerenter', {bubbles: false}));
        el.dispatchEvent(mouse('mouseenter', {bubbles: false}));
        el.dispatchEvent(pointer('pointermove'));
        el.dispatchEvent(mouse('mousemove'));
        el.dispatchEvent(pointer('pointerdown', {buttons: 1, detail: 1}));
        el.dispatchEvent(mouse('mousedown', {buttons: 1, detail: 1}));
        // 真实点击在 mousedown 后聚焦可聚焦目标；合成事件不会自动聚焦，手动补上
        try {
            if (el instanceof HTMLElement && el.tabIndex >= 0) el.focus({preventScroll: true});
        } catch (e) {}
        el.dispatchEvent(pointer('pointerup', {buttons: 0, detail: 1}));
        el.dispatchEvent(mouse('mouseup', {buttons: 0, detail: 1}));
        el.dispatchEvent(mouse('click', {buttons: 0, detail: 1}));
    }

    // press_key 的按键合成：修饰键先按下（带自己与已按修饰键的 flag）→ 主键 down/up →
    // 修饰键逆序抬起。应用全局快捷键按 e.code 匹配（comboFromEvent），故 code 必须是物理键位。
    function appActionDispatchKey(target: any, spec: any) {
        const flags = {ctrlKey: false, altKey: false, shiftKey: false, metaKey: false};
        const pressed: any[] = [];
        const modifierKeys = [
            ['ctrl', 'Control', 'ControlLeft'],
            ['alt', 'Alt', 'AltLeft'],
            ['shift', 'Shift', 'ShiftLeft'],
            ['meta', 'Meta', 'MetaLeft'],
        ];
        for (const [flag, key, code] of modifierKeys) {
            if (!spec.modifiers[flag]) continue;
            (flags as Record<string, boolean>)[flag + 'Key'] = true;
            target.dispatchEvent(new KeyboardEvent('keydown', {key, code, bubbles: true, cancelable: true, ...flags}));
            pressed.push([flag, key, code]);
        }
        target.dispatchEvent(new KeyboardEvent('keydown', {key: spec.key, code: spec.code, bubbles: true, cancelable: true, ...flags}));
        target.dispatchEvent(new KeyboardEvent('keyup', {key: spec.key, code: spec.code, bubbles: true, cancelable: true, ...flags}));
        for (let i = pressed.length - 1; i >= 0; i--) {
            const [flag, key, code] = pressed[i];
            (flags as Record<string, boolean>)[flag + 'Key'] = false;
            target.dispatchEvent(new KeyboardEvent('keyup', {key, code, bubbles: true, cancelable: true, ...flags}));
        }
    }

    function appActionDescribeNode(el: any) {
        if (!el) return null;
        let cls = '';
        try {
            cls = typeof el.className === 'string' ? el.className : ((el.getAttribute && el.getAttribute('class')) || '');
        } catch (e) {}
        const text = String(el.innerText || el.value || (el.getAttribute && el.getAttribute('aria-label')) || '')
            .replace(/\s+/g, ' ').trim().slice(0, 80);
        return {tag: String(el.tagName || '').toLowerCase(), id: el.id || '', cls: cls.slice(0, 120), text};
    }

    function appActionEditableTarget(selector: any, allowNonEditable: any) {
        let el: HTMLElement | null = null;
        if (selector) {
            try {
                el = document.querySelector(String(selector));
            } catch (e) {
                return null;
            }
        } else {
            el = document.activeElement as HTMLElement;
        }
        if (!el || el === document.body) return allowNonEditable ? (el || document.body) : null;
        const editable = el.matches && (el.matches('input, textarea') || el.isContentEditable);
        if (!editable && !allowNonEditable) return null;
        return el;
    }

// ===== 上下文内容提取 =====
    // 文档当前文本（含未保存修改）：编辑器在树/代码模式下 getText 会按当前设置序列化
    function appActionDocText(doc: any) {
        if (!doc || doc.binary) return '';
        try {
            if (doc.editor && typeof doc.editor.getText === 'function') return String(doc.editor.getText() || '');
        } catch (e) {}
        return String(doc.content || '');
    }

    function appActionTermTail(term: any, maxLines: any) {
        const buf = term && term.buffer && term.buffer.active;
        if (!buf) return '';
        const end = Number(buf.length) || 0;
        const start = Math.max(0, end - maxLines);
        const lines: any[] = [];
        for (let i = start; i < end; i++) {
            const line = buf.getLine(i);
            lines.push(line ? line.translateToString(true) : '');
        }
        return lines.join('\n');
    }

// ===== 配置与智能体快照 =====
    // —— AI 智能体（app_control get_agents / create_agent）——
    // 智能体配置的真源在 AI 面板（ai-config.json 的 agents[]，经 panel 的 aiGroupApi 读写）；
    // 这里只做参数整理与快照整形，校验/去重/编号全走 ai-agent-model 的纯函数。
    function appActionAIConfig() {
        const panel = deps.aiPanel();
        if (!panel || !panel.aiGroupApi) throw new Error('AI 面板未初始化');
        return panel.aiGroupApi.getConfig();
    }

    function appActionAgentSnapshot() {
        const config = appActionAIConfig();
        const options = listModelOptions(config.profiles, config.profileGroups);
        const labelByRef = new Map(options.map((option) => [option.ref, option.label]));
        const agents = (config.agents || []).map((agent: any) => ({
            id: agent.id,
            name: agent.name,
            role: agent.role,
            group: agent.group,
            modelRef: agent.modelRef,
            model: labelByRef.get(agent.modelRef) || '模型不可用',
            style: agent.replyStyle,
            chair: !!agent.chair,
            slowTier: !!agent.slowTier,
            enabled: agent.enabled !== false,
        }));
        return {agents, models: options.map((option) => ({ref: option.ref, label: option.label}))};
    }

// ===== 工作区与群聊信息 =====
    // 相对路径按工作区根解析（app_control 的文件/目录类动作共用）。
    function appActionWorkspacePath(raw: any) {
        const text = String(raw == null ? '' : raw).trim();
        if (!text) return '';
        // 绝对路径：盘符 / UNC / POSIX 根 / 带 scheme 的地址（mock、file、http 等）
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text) || /^[a-zA-Z]:[\\/]/.test(text) ||
            text.startsWith('\\\\') || text.startsWith('/')) {
            return text;
        }
        const cur = deps.currentRoot();
        if (!cur) return text;
        return cur.replace(/[\\/]+$/, '') + '\\' + text.replace(/^[\\/]+/, '');
    }

    // 群聊摘要（get_groups / send_group_message 共用）：成员名按当前智能体配置解析。
    function appActionGroupBrief(meta: any) {
        const agents = (appActionAIConfig().agents || []);
        const members = (meta.memberIds || []).map((id: any) => {
            const agent = agents.find((item: any) => item && item.id === id);
            return agent ? agent.name : '已删除成员';
        });
        return {
            id: meta.id,
            title: meta.title || '未命名群聊',
            mode: meta.mode,
            goal: meta.goal,
            chair: meta.chair ? {kind: meta.chair.kind, agentId: meta.chair.agentId || ''} : null,
            members,
            messageCount: meta.messageCount || 0,
            updatedAt: meta.updatedAt || 0,
            minutes: meta.minutes && meta.minutes.text
                ? {createdAt: Number(meta.minutes.createdAt) || 0, chars: String(meta.minutes.text).length, source: meta.minutes.source || ''}
                : null,
        };
    }

    // 群聊定位：id 精确 → 标题精确（大小写不敏感）；多命中要求用 id。
    function appActionResolveGroup(query: any) {
        const runtime = deps.aiGroupRuntime();
        if (!runtime) throw new Error('群聊运行时未初始化');
        const key = String(query == null ? '' : query).trim();
        if (!key) throw new Error('需要群聊 id 或标题');
        const groups = runtime.groupList() || [];
        const byId = groups.find((meta: any) => meta.id === key);
        if (byId) return byId;
        const exact = groups.filter((meta: any) => String(meta.title || '').toLowerCase() === key.toLowerCase());
        if (exact.length === 1) return exact[0];
        if (exact.length > 1) {
            throw new Error('群聊标题有多个匹配：' + exact.map((meta: any) => meta.id).join(' / ') + '；请改用 id');
        }
        throw new Error('找不到群聊「' + key + '」；现有：' +
            (groups.map((meta: any) => (meta.title || '未命名') + '（' + meta.id + '）').join('、') || '（暂无群聊，先用 create_group 创建）'));
    }

    // 按名字在官方插件市场解析安装地址；多命中/未命中都报候选。
    async function appActionInstallUrlFromName(name: any) {
        const api = deps.backend();
        if (typeof api.GetPluginMarket !== 'function') throw new Error('当前版本不支持插件市场');
        const list = (await api.GetPluginMarket()) || [];
        const key = String(name || '').trim().toLowerCase();
        const nameOf = (item: any) => [item && item.name, item && item.id, item && (item.repo || '').split('/').pop()]
            .filter(Boolean).map((value: any) => String(value).toLowerCase());
        const hits = list.filter((item: any) => nameOf(item).includes(key));
        if (hits.length === 1) return hits[0];
        if (hits.length > 1) {
            throw new Error('插件名有多个匹配：' + hits.map((item: any) => item.name + '（' + item.url + '）').join('；') + '；请改用 url 明确');
        }
        throw new Error('官方市场里没有插件「' + name + '」；可用：' +
            (list.slice(0, 30).map((item: any) => item.name).join('、') || '（市场为空或拉取失败）'));
    }

    // ===== app_control 三个新动作的参数整形（从 main.js 组合根下沉，超线治理）=====
    // 全是「读 + 整形」，不写状态：把 p 归一成宿主可直接用的值，组合根只留接线。
    function activateTabRefOf(p: any) {
        return p.id != null ? {id: p.id} : (p.index != null ? p.index : p.path);
    }
    function activateTabMissingText(p: any) {
        return p.id != null ? 'id=' + p.id : (p.index != null ? p.index : p.path);
    }
    function memoListFilterOf(p: any) {
        const f: { blockId?: string; tag?: string; q?: string } = {};
        if (p.block_id != null) f.blockId = String(p.block_id);
        if (p.tag != null && String(p.tag).trim() !== '') f.tag = String(p.tag).trim();
        if (p.q != null && String(p.q).trim() !== '') f.q = String(p.q);
        return f;
    }
    function memoListResultOf(scope: any, listed: any) {
        return {scope: scope === 'global' ? 'global' : 'workspace', text: listed.text,
            images: Array.isArray(listed.images) ? listed.images : [],
            missingImages: Array.isArray(listed.missingImages) ? listed.missingImages : []};
    }
    function assertAppPageId(pageId: any) {
        if (!pageId) throw new Error('page_id 为空；用应用页面的纯 id（如 usage-stats / schedules / agents），不是中文名称');
        return pageId;
    }

    return {
        activateTabRefOf,
        activateTabMissingText,
        memoListFilterOf,
        memoListResultOf,
        assertAppPageId,
        appActionDocInfo,
        appActionFindBrowserDoc,
        APP_TAB_KIND_LABELS,
        appTabViewOf,
        appActionDocCaret,
        appActionResolveDoc,
        appActionDispatchClick,
        appActionDispatchKey,
        appActionDescribeNode,
        appActionEditableTarget,
        appActionDocText,
        appActionTermTail,
        appActionAIConfig,
        appActionAgentSnapshot,
        appActionWorkspacePath,
        appActionGroupBrief,
        appActionResolveGroup,
        appActionInstallUrlFromName,
    };
}

// ---------- 应用状态只读快照 bundle（tool-action-registry P3 批3） ----------
// 五个 get_* 动作（get_ai / get_plugins / get_terminal / get_explorer / get_git）：执行体从
// main.js 的 switch 迁入本域模块（本模块职责即「读 + 整形」），查表直达、case 热区停止生长。
// deps 一律 getter 活引用（main.js 的 let 与跨模块引用延迟求值，不拍快照）；签名 (p, actx)，
// actx.callerSessionId 由 get_ai 透传给 bridgeGetState。守卫文案与原 case 逐字一致。
type AppStateActionsDeps = {
    aiPanel: () => any;
    backend: () => any;
    currentSidebarView: () => string;
    explorer: () => any;
    file: () => any;
    gitStateCache: () => any;
    settings: () => Record<string, any>;
    terminalUI: () => any;
};
export function createAppStateActions(deps: AppStateActionsDeps) {
    // 终端尾部文本：与 createAppActionContext 内的同名辅助同口径（两个 factory 互不共享私有函数）。
    function appActionTermTail(term: any, maxLines: any): string {
        const buf = term && term.buffer && term.buffer.active;
        if (!buf) return '';
        const end = Number(buf.length) || 0;
        const start = Math.max(0, end - Math.max(1, Number(maxLines) || 20));
        const out: string[] = [];
        for (let i = start; i < end; i++) {
            const line = buf.getLine(i);
            if (line) out.push(String(line.translateToString ? line.translateToString(true) : (line.line || '')));
        }
        return out.join('\n');
    }
    return {
        get_ai: (p: any, actx: any) => {
            const aiPanel = deps.aiPanel();
            if (!aiPanel) throw new Error('AI 面板未初始化');
            // 透传调用者会话 id：bridgeGetState 据此区分「调用者自己」与「面板查看的会话」。
            if (aiPanel.bridgeGetState) return aiPanel.bridgeGetState(actx.callerSessionId);
            return {open: !!(aiPanel.isOpen && aiPanel.isOpen()), mode: aiPanel.getMode ? aiPanel.getMode() : ''};
        },
        get_plugins: async () => {
            let list;
            try {
                list = await deps.backend().GetPlugins();
            } catch (e) {
                throw new Error('读取插件失败：' + (((e as Error)?.message) || e));
            }
            const plugins = (Array.isArray(list) ? list : []).map((plugin: any) => ({
                id: plugin.id,
                name: plugin.name,
                version: plugin.version || '',
                author: plugin.author || '',
                description: plugin.description || '',
                enabled: plugin.enabled !== false,
                extensions: Array.isArray(plugin.extensions) ? plugin.extensions : [],
            }));
            return {count: plugins.length, plugins};
        },
        get_terminal: (p: any) => {
            const terminalUI = deps.terminalUI();
            const lines = Math.max(1, Math.min(200, Math.round(Number(p.lines) || 40)));
            const sessions: any[] = [];
            for (const session of terminalUI?.sessions?.values() ?? []) {
                sessions.push({
                    id: session.id,
                    label: session.customName || session.defaultLabel || session.baseName || '',
                    shell: session.shell || '',
                    active: session.id === terminalUI.activeId,
                });
            }
            const target = terminalUI?.sessions?.get(p.id ? String(p.id) : terminalUI.activeId);
            const buffer = target?.term?.buffer?.active;
            return {
                open: !!(terminalUI && terminalUI.open),
                activeId: terminalUI?.activeId || '',
                tailAvailable: !!buffer,
                truncated: !!buffer && buffer.length > lines,
                sessions,
                tailSessionId: target ? target.id : '',
                tail: target ? appActionTermTail(target.term, lines) : '',
            };
        },
        get_explorer: () => {
            const explorer = deps.explorer();
            const selection = explorer && explorer.getSelection ? explorer.getSelection() : [];
            return {
                visible: !!deps.settings().showSidebar,
                view: deps.currentSidebarView(),
                mode: explorer && explorer.getMode ? explorer.getMode() : '',
                root: (explorer && explorer.getRoot ? explorer.getRoot() : '') || '',
                selectionCount: selection.length,
                truncated: selection.length > 50,
                selection: selection.slice(0, 50).map((item: any) => ({path: item.path, name: item.name, isDir: !!item.isDir})),
            };
        },
        get_git: () => {
            const gitStateCache = deps.gitStateCache();
            const file = deps.file();
            const changes: any[] = [];
            for (const [path, state] of gitStateCache.map) changes.push({path, state});
            changes.sort((a: any, b: any) => a.path.localeCompare(b.path));
            const counts: Record<string, number> = {};
            for (const change of changes) counts[change.state] = (counts[change.state] || 0) + 1;
            // 后端在缓存之前已经分别限制已跟踪和未跟踪条数。
            const untrackedTotal = gitStateCache.untrackedTotal ?? counts.untracked ?? 0;
            const changesTotal = gitStateCache.changesTotal ?? (changes.length - (counts.untracked || 0));
            const activeKey = file && file.path ? String(file.path).replace(/\\/g, '/') : '';
            return {
                available: !!(gitStateCache.available && gitStateCache.dir),
                dir: gitStateCache.dir || '',
                branch: gitStateCache.branch || '',
                reason: gitStateCache.reason || '',
                counts,
                repoRoot: gitStateCache.repoRoot || gitStateCache.dir || '',
                head: gitStateCache.head || '',
                stale: !!gitStateCache.stale,
                changesTotal,
                untrackedTotal,
                total: changesTotal + untrackedTotal,
                loaded: changes.length,
                countsPartial: !!gitStateCache.truncated,
                changes: changes.slice(0, 300),
                truncated: !!gitStateCache.truncated || changes.length > 300,
                activeFileState: activeKey ? (gitStateCache.map.get(activeKey) || '') : '',
            };
        },
    };
}
