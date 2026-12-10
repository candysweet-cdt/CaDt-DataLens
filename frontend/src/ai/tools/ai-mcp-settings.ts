// ai-mcp-settings.js：MCP 服务器设置页——总开关、服务器列表/状态灯、行内编辑器、
// 工具勾选面板（token 估算 / 只读批量勾选 / stale 对账标黄）、探测与重启。
// 绑定 index.html 的 ai-opt-mcp-* 元素；配置读写走 Go（MCPGetConfig / MCPWriteConfig），
// 状态来自 mcpMod.getState()（Go 事件整代快照，本模块不自行维护连接态）。
// readOnlyHint 是服务器自填的 hint，绝不作为安全判断——批量勾选只是省点击，授权动作是用户点按钮本身。
import {aiEstimateTokens} from '../core/ai-constants.ts';
import {createInput, createNumber, createTextarea} from '../../core/ui/form-controls.ts';
import {DESKTOP_MCP_SERVER} from './ai-desktop-control.ts';
import {escapeHtml} from '../../core/escape.ts';

const MCP_SERVER_NAME_RULE = /^[A-Za-z0-9_-]{1,32}$/;
// MCP 服务器超时上限（毫秒）：与 Go 侧 internal/mcp 的 mcpTimeoutMaxMs 同值，
// 护栏 test/core/backend-constants-parity 逐项比对。
export const MCP_TIMEOUT_MAX_MS = 600000;

// ---- 可测纯辅助函数 ----

// mcpMergeEnvRows：env 编辑行 → 配置 map。value 留空 + key 已存在 = 保持原值（密码框不回显，
// 不能把留空当成「删值」）；key 空行跳过；其余覆盖。
export function mcpMergeEnvRows(existing: any, rows: any) {
    const out: Record<string, any> = {};
    const seen = new Set();
    for (const row of rows || []) {
        const key = String(row.key || '').trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const value = String(row.value || '');
        out[key] = value === '' && Object.prototype.hasOwnProperty.call(existing || {}, key)
            ? (existing as Record<string, any>)[key]
            : value;
    }
    return out;
}

// mcpToolFlags：annotations 只作展示角标与留痕，绝不作为审批/安全判断。
// destructive 缺省 = true（悲观默认）。
export function mcpToolFlags(annotations: any) {
    const a = annotations && typeof annotations === 'object' ? annotations : {};
    return {
        readOnly: a.readOnlyHint === true,
        destructive: a.destructiveHint !== false,
        openWorld: a.openWorldHint === true,
    };
}

// mcpValidateServerForm：写入前表单校验（与 Go 写入期校验同规则，用户当场看到错在哪）。
// MCP_NOTES_MAX_CHARS：单条「使用约定」上限，与 Go 的 mcpNotesMaxChars 同值——
// 它原样进系统提示词，每个 server 都占上下文。
export const MCP_NOTES_MAX_CHARS = 1000;

export function mcpValidateServerForm(form: any) {
    const name = String(form.name || '').trim();
    if (!MCP_SERVER_NAME_RULE.test(name)) {
        return '服务器名只能用字母数字下划线连字符，最长 32';
    }
    const remote = String(form.transport || '').toLowerCase() === 'http';
    if (remote) {
        const url = String(form.url || '').trim();
        if (!url) return '远程来源缺少端点 URL';
        if (!/^https?:\/\//i.test(url)) return 'URL 必须以 http:// 或 https:// 开头';
        // http 仅允许本机回环（与 Go validateHTTPURL 同口径，前端提前拦下）
        if (/^http:\/\//i.test(url)) {
            let hostOk = false;
            try { hostOk = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(new URL(url).hostname.toLowerCase()); } catch (e) { hostOk = false; }
            if (!hostOk) return '远程来源只支持 https（http 仅限 127.0.0.1 / localhost）';
        }
        return '';
    }
    if (!String(form.command || '').trim()) {
        return '缺少启动命令';
    }
    if ((form.args || []).length > 128) {
        return '参数个数超过上限 128';
    }
    if (Array.from(String(form.notes || '')).length > MCP_NOTES_MAX_CHARS) {
        return '使用约定最长 ' + MCP_NOTES_MAX_CHARS + ' 字';
    }
    for (const [label, value] of [['启动超时', form.startupTimeoutMs], ['调用超时', form.callTimeoutMs], ['关闭超时', form.closeTimeoutMs]]) {
        if (value < 0 || value > MCP_TIMEOUT_MAX_MS) {
            return label + '必须在 0 或 1–' + (MCP_TIMEOUT_MAX_MS / 1000) + ' 秒之间';
        }
    }
    return '';
}

// parseHeaderLines：把「Name: Value」逐行文本解析成 map。忽略空行与无冒号行；键去重（后者覆盖）。
export function parseHeaderLines(text: any) {
    const out: Record<string, string> = {};
    for (const raw of String(text || '').split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        const idx = line.indexOf(':');
        if (idx <= 0) continue;
        const key = line.slice(0, idx).trim();
        const value = line.slice(idx + 1).trim();
        if (key) out[key] = value;
    }
    return out;
}

// buildAuthForm：构造远程鉴权的配置形态。kind=none 时清空；bearer 保留 tokenRef（由 Go 侧回填/保持）。
export function buildAuthForm(kind: any, hasToken: boolean, clearToken: boolean) {
    const k = String(kind || 'none').toLowerCase();
    if (k !== 'bearer') return {kind: 'none'};
    // 显式清除时不带 tokenRef（Go 侧置空）；否则留空 = 保持原值
    if (clearToken) return {kind: 'bearer'};
    return {kind: 'bearer'};
}

// mcpStatusMeta：六态 → 状态灯颜色与文案（§9.1）。
export function mcpStatusMeta(state: any, reason: any) {
    switch (state) {
        case 'connected': return {cls: 'ok', text: '已连接'};
        case 'connecting': return {cls: 'warn', text: '连接中'};
        case 'reconnecting': return {cls: 'warn', text: '重连中'};
        case 'failed': return {cls: 'err', text: reason === 'unclosed-generation' ? '关闭未确认（需重启应用）' : '已放弃'};
        default: return {cls: 'idle', text: '未连接'};
    }
}

// mcpApplyServerEnabled：列表行快捷启停成功后同步内存 config 的 enabled（不可变更新）。
// toggle 走 MCPSetServerEnabled 独立 RPC，绕过 writeConfig，前端 config 不会自动更新；
// 而 Go applyConfig 必发 mcp-tools-changed → 前端 renderAll/renderList 读 config 重绘，
// 不同步这里，勾选就会被旧 config 打回，只能切页 loadConfig 才恢复。
export function mcpApplyServerEnabled(config: any, name: any, enabled: any) {
    if (!config || !config.mcpServers || !Object.prototype.hasOwnProperty.call(config.mcpServers, name)) return config;
    const next = Object.assign({}, config);
    next.mcpServers = Object.assign({}, config.mcpServers);
    next.mcpServers[name] = Object.assign({}, config.mcpServers[name], {enabled: !!enabled});
    return next;
}

// ---- 设置面板工厂 ----

/**
 * createAIMcpSettings 的依赖。
 *
 * **类型由本模块内实际的 `ctx.xxx` 用法反推**（依赖倒置第 1 步：
 * 先让 deps-shape 守卫能看见这个工厂，再做契约收口）。值类型一律暂标 any ——
 * 这一步只求「零行为变化地把盲区变成可检查面」，精确签名留给后续按 A/B/D/E 归类时补。
 */
export type AIMcpSettingsDeps = {
    backend: any;
    closeAIDialog: (...args: any[]) => any;
    confirmAction: (...args: any[]) => any;
    dialogButton: (...args: any[]) => any;
    flash: (...args: any[]) => any;
    getMcpState: (...args: any[]) => any;
    onChanged: (...args: any[]) => any;
    openAIDialog: (...args: any[]) => any;
    // openExternalUrl：打开系统浏览器（OAuth 授权 URL）。可选：无宿主时退 window.open。
    openExternalUrl?: (url: string) => any;
};

// segmentedToggle：弹层内的二选一切换（传输类型 / 鉴权方式）。用按钮而不是原生 select——
// 选项只有两个，分段按钮比下拉更快；也避开「业务层不得裸建 select」的工厂守卫。
// 返回 {element, getValue, setValue}：element 挂进弹层，getValue 读当前值。
export function segmentedToggle(options: Array<{value: string; label: string}>, initial: string, onChange?: (value: string) => void) {
    let current = initial;
    const wrap = document.createElement('div');
    wrap.className = 'ai-seg-toggle';
    const buttons: Array<{btn: HTMLButtonElement; value: string}> = [];
    const sync = () => {
        for (const item of buttons) {
            // 用 className 拼而不是 classList.toggle：测试 DOM 桩没有 classList（与 createInput 同口径）
            item.btn.className = 'dlg-btn ai-seg-btn' + (item.value === current ? ' is-on' : '');
            item.btn.setAttribute('aria-pressed', item.value === current ? 'true' : 'false');
        }
    };
    for (const opt of options) {
        const btn = document.createElement('button') as HTMLButtonElement;
        btn.type = 'button';
        btn.className = 'dlg-btn ai-seg-btn';
        btn.textContent = opt.label;
        btn.addEventListener('click', () => {
            if (current === opt.value) return;
            current = opt.value;
            sync();
            if (onChange) onChange(current);
        });
        wrap.appendChild(btn);
        buttons.push({btn, value: opt.value});
    }
    const getValue = () => current;
    const setValue = (v: string) => { current = v; sync(); };
    sync();
    return {element: wrap, getValue, setValue};
}

// renderRegistryResults：把 Registry 候选渲染成可点列表。只做展示与「填充」，不写盘。
export function renderRegistryResults(host: HTMLElement, candidates: any[], onPick: (c: any) => void) {
    host.textContent = '';
    if (!candidates.length) {
        host.textContent = '没有匹配的结果（或 Registry 暂不可用）';
        return;
    }
    for (const c of candidates) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'dlg-btn ai-mcp-registry-row';
        row.style.display = 'block';
        row.style.textAlign = 'left';
        row.textContent = (c.title || c.name) + ' · ' + (c.transport === 'http' ? '远程' : '本地')
            + (c.version ? ' · v' + c.version : '') + (c.description ? ' — ' + c.description : '');
        row.addEventListener('click', () => onPick(c));
        host.appendChild(row);
    }
}

// applyRegistryCandidate：把候选填进编辑器字段（switch 传输 → 填命令/URL）。不信任、不落盘。
export function applyRegistryCandidate(c: any, controls: any) {
    const {nameCtl, transportToggle, urlCtl, cmdCtl, argsCtl, syncGroups} = controls;
    if (nameCtl && c.name) {
        // 只用末段做名字（完整名带命名空间斜杠，不能直接当 server 名）
        nameCtl.control.value = String(c.title || c.name).replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 32);
    }
    if (c.transport === 'http') {
        if (transportToggle) transportToggle.setValue('http');
        if (urlCtl) urlCtl.control.value = c.url || '';
    } else {
        if (transportToggle) transportToggle.setValue('stdio');
        if (cmdCtl) cmdCtl.control.value = c.command || '';
        if (argsCtl) argsCtl.control.value = (c.args || []).join('\n');
    }
    if (syncGroups) syncGroups();
}

export function createAIMcpSettings(ctx: AIMcpSettingsDeps) {
    const backend = (ctx && ctx.backend) || {};
    const getMcpState = (ctx && ctx.getMcpState) || (() => ({enabled: false, servers: []}));
    const flash = (ctx && ctx.flash) || (() => {});
    const confirmAction = (ctx && ctx.confirmAction) || ((message: any, action: any) => { if (window.confirm(message)) action(); });
    const onChanged = (ctx && ctx.onChanged) || (() => {});
    // 服务器编辑器用独立弹层（仿「添加生图模型」的居中弹窗），这三个是弹层三件套
    const openAIDialog = (ctx && ctx.openAIDialog) || null;
    const closeAIDialog = (ctx && ctx.closeAIDialog) || (() => {});
    const dialogButton = (ctx && ctx.dialogButton) || ((label: any, className: any, onClick: any) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = className || 'dlg-btn';
        btn.textContent = label;
        if (onClick) btn.addEventListener('click', onClick);
        return btn;
    });

    let config: any = null;      // MCPConfig（Go 读写）
    let editingName: any = null; // null = 未在编辑；'' = 新建；其他 = 编辑该 server
    let toolsPanel: any = null;  // {name, tools, checked:Set}
    let openDiagName: any = null;

    const el: {
        enabled: HTMLInputElement | null;
        add: HTMLElement | null;
        list: HTMLElement | null;
        editor?: HTMLElement | null;
    } = {
        enabled: document.getElementById('ai-opt-mcp-enabled') as HTMLInputElement | null,
        add: document.getElementById('ai-opt-mcp-add'),
        list: document.getElementById('ai-opt-mcp-list'),
    };

    function bind() {
        const enabledEl = el.enabled;
        if (enabledEl) {
            enabledEl.addEventListener('change', async () => {
                const checked = enabledEl.checked;
                // 首次渲染前 config 可能还没读（旧路径下这里静默 return，点了像没反应）：
                // 先补读一次，仍拿不到就把勾选回弹，不留下「看着开了其实没写」的假象。
                if (!config) await loadConfig().catch(() => {});
                if (!config) {
                    enabledEl.checked = !checked;
                    flash('MCP 配置读取失败，开关未保存', true);
                    return;
                }
                await writeConfig(Object.assign({}, config, {enabled: checked}));
            });
        }
        if (el.add) {
            el.add.addEventListener('click', () => {
                openServerEditor('');
            });
        }
    }

    async function loadConfig() {
        if (typeof backend.MCPGetConfig !== 'function') {
            config = {version: 1, enabled: true, mcpServers: {}};
            return;
        }
        try {
            const cfg = await backend.MCPGetConfig();
            config = cfg && typeof cfg === 'object' ? cfg : {version: 1, enabled: true, mcpServers: {}};
            if (!config.mcpServers) config.mcpServers = {};
        } catch (e) {
            config = null;
            renderList();
            if (el.editor) el.editor.innerHTML = '<div class="fmt-hint hint-indent">配置文件读取失败：' + escapeHtml(String(((e as Error)?.message) || e)) + '</div>';
            throw e; // 调用方（refreshSettings）已有 flash 渠道
        }
    }

    async function writeConfig(next: any) {
        if (!next.mcpServers) next.mcpServers = {};
        next.version = 1;
        try {
            await backend.MCPWriteConfig(next);
            config = next;
            editingName = null;
            toolsPanel = null;
            onChanged();
            renderAll();
            return true;
        } catch (e) {
            flash('MCP 配置保存失败：' + String(((e as Error)?.message) || e), true);
            return false;
        }
    }

    function statusOf(name: any) {
        const st = getMcpState();
        const server = (st.servers || []).find((s: any) => s.name === name);
        return server || {name, state: 'closed', tools: [], staleTools: [], toolCount: 0};
    }

    // runOAuthLogin：两段式 OAuth 登录。后端 Begin 产出授权 URL 与 flowID（PKCE/state 留在后端），
    // 前端用系统浏览器打开该 URL，再调 Finish 等回调、换令牌、加密落库。
    // 期间显示进度；成功/失败都刷新状态文字，不阻塞弹层其它操作。
    async function runOAuthLogin(sourceID: string, statusEl: HTMLElement, btn: HTMLButtonElement) {
        if (typeof backend.ToolsConfigOAuthBegin !== 'function' || typeof backend.ToolsConfigOAuthFinish !== 'function') {
            flash('当前版本不支持 OAuth 登录（请重新构建或更新应用）', true);
            return;
        }
        const prevText = statusEl.textContent;
        btn.disabled = true;
        statusEl.textContent = '正在发起授权…';
        let flowId = '';
        try {
            const begin = await backend.ToolsConfigOAuthBegin(sourceID);
            const authUrl = String((begin && begin.authUrl) || '');
            flowId = String((begin && begin.flowId) || '');
            if (!authUrl || !flowId) throw new Error('后端未返回授权地址');
            // 打开系统浏览器（Wails 运行时能力由宿主注入；这里经 backend 的通用入口）
            const opened = openAuthUrl(authUrl);
            if (!opened) throw new Error('无法打开系统浏览器');
            statusEl.textContent = '等待授权完成（在浏览器里确认）…';
            await backend.ToolsConfigOAuthFinish(sourceID, flowId);
            statusEl.textContent = '已授权（OAuth）';
            flash('OAuth 授权成功');
            // 忽略原因：令牌已加密落库，回读失败只影响界面显示；错误会在下次 loadConfig 暴露
            await loadConfig().catch(() => {});
            renderAll();
            onChanged();
        } catch (e) {
            statusEl.textContent = prevText || '授权失败';
            flash('OAuth 授权失败：' + ((e as Error)?.message || e), true);
        } finally {
            btn.disabled = false;
        }
    }

    // openAuthUrl：打开系统浏览器。优先宿主注入的 openExternalUrl（Wails BrowserOpenURL），
    // 退路用 window.open（dev / 无宿主时）。返回是否尝试成功。
    function openAuthUrl(url: string): boolean {
        const opener = (ctx as any).openExternalUrl;
        if (typeof opener === 'function') {
            try { opener(url); return true; } catch (e) {
                // 忽略原因：宿主打开失败时退回 window.open，错误在下面那条路径统一处理
            }
        }
        try {
            if (typeof window !== 'undefined' && typeof (window as any).open === 'function') {
                (window as any).open(url, '_blank', 'noopener');
                return true;
            }
        } catch (e) {
            // 忽略原因：无浏览器环境（如纯 Node 测试），返回 false 由调用方提示
        }
        return false;
    }

    function renderAll() {
        renderSwitch();
        renderList();
        renderToolsPanel();
    }

    function renderSwitch() {
        if (el.enabled && config) el.enabled.checked = config.enabled !== false;
    }

    function renderList() {
        if (!el.list) return;
        // 页内重绘保滚动：列表在应用页面标签页的 .apppage-scroll 里整段替换时，内容高度
        // 瞬间塌陷会把 scrollTop 钳到 0（MCP 状态事件高频触发本函数，表现为「过一会置顶」）。
        // 先记下位置、替换完写回；不在标签页里（停靠区）时 scroller 为 null 跳过。
        const scroller = el.list.closest('.apppage-scroll') as HTMLElement | null;
        const prevTop = scroller ? scroller.scrollTop : 0;
        const restoreTop = () => { if (scroller) scroller.scrollTop = prevTop; };
        if (!config) {
            el.list.innerHTML = '';
            restoreTop();
            return;
        }
        const names = Object.keys(config.mcpServers).filter((name: any) => name !== DESKTOP_MCP_SERVER);
        if (!names.length) {
            el.list.innerHTML = '<div class="fmt-hint hint-indent">尚未配置服务器。npx / uvx 型命令首次启动可能需要下载依赖，稍慢属正常。</div>';
            restoreTop();
            return;
        }
        const st = getMcpState();
        const frag = document.createElement('div');
        for (const name of names) {
            const cfg = config.mcpServers[name];
            const meta = mcpStatusMeta(statusOf(name).state, statusOf(name).reason);
            const live = st.servers.find((s: any) => s.name === name);
            const toolCount = live ? (live.toolCount || 0) : 0;
            const enabledOn = cfg.enabled !== false;
            const remote = String(cfg.transport || '').toLowerCase() === 'http';
            const transportBadge = remote
                ? '<span class="ai-mcp-badge" data-tip="远程 Streamable HTTP：' + escapeHtml(cfg.url || '') + '">远程</span>'
                : '<span class="ai-mcp-badge" data-tip="本地命令（stdio）：' + escapeHtml(cfg.command || '') + '">本地</span>';
            const row = document.createElement('div');
            row.className = 'ai-mcp-server-row';
            row.innerHTML =
                '<span class="ai-mcp-lamp ai-mcp-lamp-' + meta.cls + '" data-tip="' + escapeHtml(meta.text) + '"></span>' +
                '<span class="ai-mcp-server-name">' + escapeHtml(name) + '</span>' +
                transportBadge +
                '<span class="ai-mcp-server-tools">' + toolCount + '/' + (cfg.enabledTools || []).length + ' 工具</span>' +
                '<label class="ai-mcp-inline-label"><input type="checkbox" data-mcp-toggle="' + escapeHtml(name) + '"' + (enabledOn ? ' checked' : '') + '>启用</label>' +
                '<button type="button" class="dlg-btn" data-mcp-tools="' + escapeHtml(name) + '">工具</button>' +
                '<button type="button" class="dlg-btn" data-mcp-edit="' + escapeHtml(name) + '">编辑</button>' +
                '<button type="button" class="dlg-btn" data-mcp-remove="' + escapeHtml(name) + '">删除</button>';
            frag.appendChild(row);
            // 诊断行：状态灯点击展开（重连细节 / 最近 stderr 由 Go 侧日志承载，这里给状态与原因）
            if (openDiagName === name) {
                const diag = document.createElement('div');
                diag.className = 'ai-mcp-diag';
                const s = statusOf(name);
                const lastErr = s.lastError ? escapeHtml(s.lastError) : '（无）';
                const retry = s.nextRetryAt && s.state === 'reconnecting'
                    ? '，下次重试 ' + new Date(s.nextRetryAt).toLocaleTimeString()
                    : '';
                const attempt = s.state === 'reconnecting' ? '（第 ' + s.attempt + '/' + s.maxAttempt + ' 次）' : '';
                diag.innerHTML = '<div class="fmt-hint hint-indent">状态：' + escapeHtml(meta.text) + attempt + retry +
                    '；最近错误：' + lastErr + '</div>' +
                    '<button type="button" class="dlg-btn" data-mcp-probe="' + escapeHtml(name) + '">测试连接</button> ' +
                    '<button type="button" class="dlg-btn" data-mcp-restart="' + escapeHtml(name) + '">重启</button>' +
                    '<span class="ai-mcp-probe-result" data-mcp-probe-result="' + escapeHtml(name) + '"></span>';
                frag.appendChild(diag);
            }
        }
        el.list.innerHTML = '';
        el.list.appendChild(frag);
        restoreTop();
    }

    // ---- 服务器编辑器：独立弹层（仿「添加生图模型」的居中弹窗） ----

    // fieldRow / fieldStack：与生图模型弹层同构的行式布局（.set-row / .set-row-top）。
    // 多行输入（参数、环境变量）走 fieldStack 独占整行——塞进 .set-control 会被定宽压成窄缝。
    function fieldRow(title: any, desc: any, ...controlEls: any) {
        const row = document.createElement('div');
        row.className = 'set-row';
        const main = document.createElement('div');
        main.className = 'set-main';
        const t = document.createElement('div');
        t.className = 'set-title';
        t.textContent = title;
        main.appendChild(t);
        if (desc) {
            const d = document.createElement('div');
            d.className = 'set-desc';
            d.textContent = desc;
            main.appendChild(d);
        }
        const box = document.createElement('div');
        box.className = 'set-control';
        for (const el of controlEls) if (el) box.appendChild(el);
        row.append(main, box);
        return row;
    }

    function fieldStack(title: any, desc: any, controlEl: any) {
        const row = document.createElement('div');
        row.className = 'set-row-top';
        const main = document.createElement('div');
        main.className = 'set-main';
        const t = document.createElement('div');
        t.className = 'set-title';
        t.textContent = title;
        main.appendChild(t);
        if (desc) {
            const d = document.createElement('div');
            d.className = 'set-desc';
            d.textContent = desc;
            main.appendChild(d);
        }
        row.appendChild(main);
        if (controlEl) row.appendChild(controlEl);
        return row;
    }

    // openServerEditor：添加 / 编辑服务器的弹层。name 为空串 = 新建。
    function openServerEditor(name: any) {
        if (!openAIDialog) {
            flash('对话框不可用，无法打开服务器编辑器', true);
            return;
        }
        const cfg = (name && config.mcpServers[name]) || {};
        const isNew = !name;
        editingName = name;

        const nameCtl = createInput({value: name || '', placeholder: '例如 everything', maxlength: 32, spellcheck: false});
        const cmdCtl = createInput({value: cfg.command || '', placeholder: '例如 npx、可执行文件路径', spellcheck: false});
        const argsCtl = createTextarea({value: (cfg.args || []).join('\n'), rows: 4, spellcheck: false, placeholder: '每行一个参数'});
        const cwdCtl = createInput({value: cfg.cwd || '', placeholder: '留空 = 继承应用目录', spellcheck: false});
        // 使用约定：原样注入系统提示词的 <mcp_server_notes> 块。上限与 Go 侧 ValidateServer 一致。
        const notesCtl = createTextarea({
            value: cfg.notes || '', rows: 3, spellcheck: false,
            placeholder: '例如：提交前先校验字段长度；一次最多提交 10 条；按来源分批提交',
        });
        notesCtl.control.maxLength = MCP_NOTES_MAX_CHARS;
        const timeoutCtl = (seconds: any, label: any) => createNumber({
            className: 'ai-mcp-timeout',
            value: seconds, min: 1, max: 600, attrs: {'aria-label': label},
        });
        const t1Ctl = timeoutCtl(Math.round((cfg.startupTimeoutMs || 30000) / 1000), '启动超时（秒）');
        const t2Ctl = timeoutCtl(Math.round((cfg.callTimeoutMs || 60000) / 1000), '调用超时（秒）');
        const t3Ctl = timeoutCtl(Math.round((cfg.closeTimeoutMs || 5000) / 1000), '关闭超时（秒）');

        // ---- 传输类型（P2）：本地 stdio / 远程 Streamable HTTP，分段按钮切换字段组 ----
        const isRemote = String(cfg.transport || '').toLowerCase() === 'http';
        // 字段组显隐由 syncGroups 控制（下方定义后立即调用一次）
        let syncGroups = () => {};
        const transportToggle = segmentedToggle([
            {value: 'stdio', label: '本地命令'},
            {value: 'http', label: '远程 URL'},
        ], isRemote ? 'http' : 'stdio', () => syncGroups());
        const urlCtl = createInput({value: cfg.url || '', placeholder: 'https://example.com/mcp', spellcheck: false});
        // 请求头：一行一个 "Name: Value"
        const headersCtl = createTextarea({
            value: Object.entries(cfg.headers || {}).map(([k, v]) => k + ': ' + v).join('\n'),
            rows: 3, spellcheck: false, placeholder: '每行一个，如 X-Tenant: acme',
        });
        // 鉴权：有令牌即 Bearer；令牌加密存本机，配置只有引用。
        const authKindCtl = segmentedToggle([
            {value: 'none', label: '无需鉴权'},
            {value: 'bearer', label: 'Bearer 令牌'},
        ], cfg.auth?.kind === 'bearer' ? 'bearer' : 'none');
        const hasToken = !!cfg.auth?.tokenRef;
        const tokenCtl = createInput({
            type: 'password', className: 'dlg-input', autocomplete: 'new-password',
            placeholder: hasToken ? '已保存；留空保持不变' : '粘贴令牌（只保存在本机、加密）',
        });
        const clearTokenBtn = document.createElement('button');
        clearTokenBtn.type = 'button';
        clearTokenBtn.className = 'dlg-btn';
        clearTokenBtn.textContent = '清除已存令牌';
        clearTokenBtn.style.display = hasToken ? '' : 'none';
        let pendingClearToken = false;
        clearTokenBtn.addEventListener('click', () => {
            pendingClearToken = true;
            tokenCtl.control.value = '';
            clearTokenBtn.style.display = 'none';
            flash('保存后将清除该来源已存的令牌');
        });

        // 环境变量：值不回显（密码框），留空 = 保持原值
        const envBox = document.createElement('div');
        envBox.className = 'ai-mcp-env-list';

        type EnvRow = {key: string; initialKey?: string; value: string};
        function collectEnvRows(): EnvRow[] {
            return [...envBox.querySelectorAll<HTMLElement>('.ai-mcp-env-row')].map((line) => ({
                key: (line.querySelector<HTMLInputElement>('.ai-mcp-env-key'))?.value || '',
                initialKey: (line.querySelector<HTMLInputElement>('.ai-mcp-env-key'))?.dataset.initialKey || '',
                value: (line.querySelector<HTMLInputElement>('.ai-mcp-env-val'))?.value || '',
            }));
        }

        function renderEnvRows(rows: Array<{key: string; value: string}>) {
            envBox.innerHTML = '';
            for (const row of rows) {
                const line = document.createElement('div');
                line.className = 'ai-mcp-env-row';
                const keyCtl = createInput({className: 'dlg-input ai-mcp-env-key', placeholder: '变量名', value: row.key || '', spellcheck: false});
                keyCtl.control.dataset.initialKey = row.key || '';
                const valCtl = createInput({className: 'dlg-input ai-mcp-env-val', type: 'password', placeholder: '值（留空 = 保持原值）', autocomplete: 'new-password'});
                line.append(keyCtl.element, valCtl.element);
                envBox.appendChild(line);
            }
        }

        renderEnvRows(Object.keys(cfg.env || {}).map((key: any) => ({key, value: ''})));

        const envAddBtn = document.createElement('button');
        envAddBtn.type = 'button';
        envAddBtn.className = 'dlg-btn';
        envAddBtn.textContent = '加一条环境变量';
        envAddBtn.addEventListener('click', () => {
            renderEnvRows(collectEnvRows().concat([{key: '', value: ''}]));
        });
        const envWrap = document.createElement('div');
        envWrap.append(envBox, envAddBtn);

        // ---- 两套字段组：stdio（命令/参数/cwd/env）与 http（URL/请求头/鉴权）按 transport 切换 ----
        const stdioGroup = document.createElement('div');
        stdioGroup.append(
            fieldRow('启动命令', '例如 npx、可执行文件路径；将在本机执行', cmdCtl.element),
            fieldStack('参数（每行一个）', '', argsCtl.element),
            fieldRow('工作目录', '留空 = 继承应用目录', cwdCtl.element),
            fieldStack('环境变量', '值留空 = 保持原值；已存的值不回显', envWrap),
        );
        const httpGroup = document.createElement('div');
        const authRow = document.createElement('div');
        authRow.style.display = 'flex';
        authRow.style.gap = '8px';
        authRow.style.alignItems = 'center';
        authRow.append(authKindCtl.element, tokenCtl.element, clearTokenBtn);
        // OAuth 登录（P3）：仅已有来源可发起（新建来源要先保存一次拿到 sourceID）。
        const oauthStatusEl = document.createElement('span');
        oauthStatusEl.className = 'fmt-hint';
        const isOAuth = cfg.auth?.kind === 'oauth';
        oauthStatusEl.textContent = isOAuth
            ? (hasToken ? '已授权（OAuth）' : 'OAuth 未完成授权')
            : '';
        const oauthBtn = document.createElement('button');
        oauthBtn.type = 'button';
        oauthBtn.className = 'dlg-btn';
        oauthBtn.textContent = isOAuth ? '重新登录' : '用 OAuth 登录';
        oauthBtn.disabled = isNew; // 新建来源还没落盘，没有 sourceID
        oauthBtn.addEventListener('click', () => {
            if (isNew) {
                flash('请先保存该来源，再发起 OAuth 登录', true);
                return;
            }
            void runOAuthLogin(String(editingName), oauthStatusEl, oauthBtn);
        });
        const oauthRow = document.createElement('div');
        oauthRow.style.display = 'flex';
        oauthRow.style.gap = '8px';
        oauthRow.style.alignItems = 'center';
        oauthRow.append(oauthBtn, oauthStatusEl);
        httpGroup.append(
            fieldRow('端点 URL', 'https://…；仅 https（http 只允许本机回环 127.0.0.1）', urlCtl.element),
            fieldStack('请求头（每行一个 Name: Value）', '静态附加到每个请求；协议必需的 Accept/Content-Type 不被覆盖', headersCtl.element),
            fieldStack('Bearer 令牌', '手填令牌加密存于本机（0600），配置里只有引用', authRow),
            fieldStack('OAuth 授权', '授权码 + PKCE 走系统浏览器；令牌同样加密存本机，只对该端点有效', oauthRow),
        );

        const body = document.createElement('div');
        // ---- 从 Registry 浏览（P4）：仅新建来源时给入口；结果是「建议」，点击填充字段 ----
        const registryBlock = document.createElement('div');
        if (isNew && typeof backend.MCPRegistrySearch === 'function') {
            const searchCtl = createInput({className: 'dlg-input', placeholder: '按名字搜索官方 MCP Registry，如 filesystem', spellcheck: false});
            const searchBtn = document.createElement('button');
            searchBtn.type = 'button';
            searchBtn.className = 'dlg-btn';
            searchBtn.textContent = '搜索';
            const results = document.createElement('div');
            results.className = 'ai-mcp-registry-results';
            const searchRow = document.createElement('div');
            searchRow.style.display = 'flex';
            searchRow.style.gap = '8px';
            searchRow.append(searchCtl.element, searchBtn);
            const doSearch = async () => {
                results.textContent = '搜索中…';
                try {
                    const list = await backend.MCPRegistrySearch(searchCtl.control.value.trim(), 20);
                    renderRegistryResults(results, Array.isArray(list) ? list : [], (c: any) => {
                        // 点击候选：填充字段（不直接落盘、不自动信任）
                        applyRegistryCandidate(c, {nameCtl, transportToggle, urlCtl, cmdCtl, argsCtl, syncGroups: () => syncGroups()});
                        flash('已填入候选，请核对后保存');
                    });
                } catch (e) {
                    results.textContent = '搜索失败：' + ((e as Error)?.message || e);
                }
            };
            searchBtn.addEventListener('click', () => void doSearch());
            searchCtl.control.addEventListener('keydown', (ev: any) => { if (ev.key === 'Enter') { ev.preventDefault(); void doSearch(); } });
            registryBlock.append(
                fieldStack('从 Registry 浏览（可选）', '搜索官方 MCP Registry；结果只是建议，保存前请自行核对来源与权限', searchRow),
                results,
            );
        }
        body.append(
            fieldRow('名称', '字母数字下划线连字符，最长 32；也用作工具前缀 mcp__名称__', nameCtl.element),
            fieldRow('传输类型', '本地命令在本机起子进程；远程 URL 走 Streamable HTTP', transportToggle.element),
            registryBlock,
            stdioGroup,
            httpGroup,
            fieldStack('使用约定', '会注入系统提示词（≤1000 字），告诉模型这个 server 该怎么用；不要写密钥', notesCtl.element),
            fieldRow('启动超时（秒）', '等待服务器就绪的上限', t1Ctl.element),
            fieldRow('调用超时（秒）', '单次 tools/call 的等待上限', t2Ctl.element),
            fieldRow('关闭超时（秒）', '停止并等待退出的上限', t3Ctl.element),
        );

        syncGroups = () => {
            const remote = transportToggle.getValue() === 'http';
            (stdioGroup as HTMLElement).style.display = remote ? 'none' : '';
            (httpGroup as HTMLElement).style.display = remote ? '' : 'none';
        };
        syncGroups();

        const cancelBtn = dialogButton('取消', 'dlg-btn', () => {
            editingName = null;
            closeAIDialog();
        });
        const saveBtn = dialogButton('保存', 'dlg-btn primary', () => {
            void saveServerEditor();
        });

        openAIDialog((isNew ? '添加 MCP 服务器' : '编辑 MCP 服务器') + (name ? ' · ' + name : ''),
            [body], [cancelBtn, saveBtn], {top: true, wide: true});

        // 收集与落盘：闭包持有控件，不再依赖 DOM id 查询
        async function saveServerEditor() {
            const serverName = nameCtl.control.value.trim();
            const transport = transportToggle.getValue() === 'http' ? 'http' : 'stdio';
            const command = cmdCtl.control.value.trim();
            const args = argsCtl.control.value.split('\n').map((s: any) => s.trim()).filter(Boolean);
            const cwd = cwdCtl.control.value.trim();
            const url = urlCtl.control.value.trim();
            const headers = parseHeaderLines(headersCtl.control.value);
            const t1 = Math.max(0, Math.round(Number(t1Ctl.control.value) || 0)) * 1000;
            const t2 = Math.max(0, Math.round(Number(t2Ctl.control.value) || 0)) * 1000;
            const t3 = Math.max(0, Math.round(Number(t3Ctl.control.value) || 0)) * 1000;
            // 环境变量：mcpMergeEnvRows 只输出当前行 → 删键 / 改名自动生效；留空 = 保持原值
            const existingEnv = Object.assign({}, (editingName && config.mcpServers[editingName]) || {}).env || {};
            const env = mcpMergeEnvRows(existingEnv, collectEnvRows().filter((r: any) => r.key));

            // 使用约定：空白就删掉该字段（不留下 notes:''），与 Go 侧的 omitempty 口径一致
            const baseForm: any = {
                name: serverName, startupTimeoutMs: t1, callTimeoutMs: t2, closeTimeoutMs: t3,
                ...(notesCtl.control.value.trim() ? {notes: notesCtl.control.value.trim().slice(0, MCP_NOTES_MAX_CHARS)} : {}),
            };
            const form = transport === 'http'
                ? {...baseForm, transport, url, headers, auth: buildAuthForm(authKindCtl.getValue(), hasToken, pendingClearToken)}
                : {...baseForm, command, args, cwd, env};
            const error = mcpValidateServerForm(form);
            if (error) {
                flash(error, true);
                return;
            }
            if (!isNew && serverName !== editingName && config.mcpServers[serverName]) {
                flash('服务器名 ' + serverName + ' 已存在', true);
                return;
            }
            const typedToken = transport === 'http' && authKindCtl.getValue() === 'bearer'
                ? String(tokenCtl.control.value || '').trim() : '';
            const proceed = () => {
                const next = Object.assign({}, config);
                next.mcpServers = Object.assign({}, config.mcpServers);
                if (!isNew && editingName && editingName !== serverName) delete next.mcpServers[editingName];
                next.mcpServers[serverName] = Object.assign({
                    enabledTools: (editingName && !isNew && config.mcpServers[editingName] && config.mcpServers[editingName].enabledTools) || [],
                }, form);
                void writeConfig(next).then(async (ok: any) => {
                    if (!ok) return; // 落盘失败：弹层保持打开，用户改完再试
                    // 令牌走独立加密绑定（MCPConfig 只有 tokenRef、不搬运明文）
                    if (transport === 'http') {
                        try {
                            if (typedToken) {
                                if (typeof backend.ToolsConfigSetSourceToken === 'function') {
                                    await backend.ToolsConfigSetSourceToken(serverName, typedToken);
                                }
                            } else if (pendingClearToken) {
                                if (typeof backend.ToolsConfigClearSourceToken === 'function') {
                                    await backend.ToolsConfigClearSourceToken(serverName);
                                }
                            }
                        } catch (e) {
                            flash('令牌保存失败：' + ((e as Error)?.message || e), true);
                            return;
                        }
                        // 忽略原因：令牌已落盘，回读失败只影响界面显示；错误会在下次 loadConfig 暴露
                        await loadConfig().catch(() => {});
                    }
                    closeAIDialog();
                    // §15.1 两步走：保存成功 → 异步拉工具清单 → 打开勾选面板（默认全不勾）
                    openToolsPanel(serverName);
                });
            };
            if (isNew && transport === 'stdio') {
                confirmAction('该命令会在本机执行，等同于你自己运行它：\n' + command + (args.length ? ' ' + args.join(' ') : '') + '\n确认添加？', proceed);
            } else {
                proceed();
            }
        }
    }

    // ---- 工具勾选面板 ----

    async function openToolsPanel(name: any) {
        if (typeof backend.MCPListServerTools !== 'function') return;
        let tools;
        try {
            tools = await backend.MCPListServerTools(name);
        } catch (e) {
            flash('拉取工具清单失败：' + String(((e as Error)?.message) || e), true);
            return;
        }
        const cfg = config.mcpServers[name] || {};
        toolsPanel = {
            name,
            tools: tools || [],
            checked: new Set(cfg.enabledTools || []),
        };
        renderToolsPanel();
    }

    function renderToolsPanel() {
        if (!el.list) return;
        let panel = el.list.querySelector('#ai-opt-mcp-tools');
        if (!toolsPanel) {
            if (panel) panel.remove();
            return;
        }
        // 面板跟随所属服务器行展开（插在行后，同诊断行）。整块列表重绘会把面板一起清掉，
        // renderAll 的顺序是 renderList → renderToolsPanel，这里每次重新挂回去。
        const rowBtn = el.list.querySelector('button[data-mcp-tools="' + CSS.escape(toolsPanel.name) + '"]');
        const row = rowBtn && rowBtn.closest('.ai-mcp-server-row');
        if (!row) {
            // 服务器被删除 / 改名：面板一并收起
            toolsPanel = null;
            if (panel) panel.remove();
            return;
        }
        // 每次重建 panel 节点：panel.innerHTML 只替换子节点、不换 panel 本身，
        // 复用节点会让下方 4 个按钮与 change 监听逐次叠加（MCP 事件高频触发时持续累积）。
        // 新建节点让旧节点连同其监听器一起被 GC，是消除累积的最小可靠修法。
        if (panel) panel.remove();
        panel = document.createElement('div');
        panel.id = 'ai-opt-mcp-tools';
        const anchor = row.nextElementSibling && row.nextElementSibling.classList.contains('ai-mcp-diag')
            ? row.nextElementSibling
            : row;
        anchor.after(panel);
        const st = getMcpState().servers.find((s: any) => s.name === toolsPanel.name);
        const stale = new Set((st && st.staleTools) || []);
        const rows = toolsPanel.tools.map((tool: any) => {
            const flags = mcpToolFlags(tool.annotations);
            const badges: any[] = [];
            if (flags.destructive) badges.push('<span class="ai-mcp-badge ai-mcp-badge-warn" data-tip="destructiveHint（服务器自填，不可作为安全保证）">写</span>');
            if (flags.openWorld) badges.push('<span class="ai-mcp-badge ai-mcp-badge-warn" data-tip="openWorldHint：工具会接触外部实体">外</span>');
            const tokens = aiEstimateTokens(JSON.stringify({d: tool.description, s: tool.inputSchema}));
            const isStale = stale.has(tool.name);
            return '<label class="ai-mcp-tool-row' + (isStale ? ' ai-mcp-stale' : '') + '">' +
                '<input type="checkbox" data-mcp-tool="' + escapeHtml(tool.name) + '"' + (toolsPanel.checked.has(tool.name) ? ' checked' : '') + '> ' +
                '<span class="ai-mcp-tool-name">' + escapeHtml(tool.name) + badges.join('') + (isStale ? ' <span class="ai-mcp-badge ai-mcp-badge-stale" data-tip="该工具已不在服务器清单中，保存时将被移除">已失效</span>' : '') + '</span>' +
                '<span class="ai-mcp-tool-desc">' + escapeHtml(String(tool.description || '').slice(0, 120)) + '</span>' +
                '<span class="ai-mcp-tool-tokens">≈' + tokens + ' tok</span></label>';
        }).join('');
        panel.innerHTML =
            '<div class="ai-mcp-tools-head"><b>' + escapeHtml(toolsPanel.name) + ' 的工具</b>' +
            '<button type="button" class="dlg-btn" id="ai-mcp-tools-ro">勾选只读声明</button> ' +
            '<button type="button" class="dlg-btn" id="ai-mcp-tools-all">全选</button> ' +
            '<button type="button" class="dlg-btn" id="ai-mcp-tools-save">保存勾选</button> ' +
            '<button type="button" class="dlg-btn" id="ai-mcp-tools-close">关闭</button></div>' +
            '<div class="fmt-hint hint-indent">「只读」等角标是服务器自行填写的声明，不可作为安全保证；勾选 = 授权 AI 调用该工具。</div>' +
            '<div class="ai-mcp-tools-list">' + rows + '</div>';
        const q = (sel: string) => panel.querySelector<HTMLElement>(sel)!; // 元素由上方 innerHTML 写入，确定存在
        q('#ai-mcp-tools-ro').addEventListener('click', () => {
            for (const tool of toolsPanel.tools) {
                if (tool.annotations && tool.annotations.readOnlyHint === true) toolsPanel.checked.add(tool.name);
            }
            syncCheckboxes();
        });
        q('#ai-mcp-tools-all').addEventListener('click', () => {
            toolsPanel.checked = new Set(toolsPanel.tools.map((tool: any) => tool.name));
            syncCheckboxes();
        });
        q('#ai-mcp-tools-close').addEventListener('click', () => {
            toolsPanel = null;
            renderToolsPanel();
        });
        q('#ai-mcp-tools-save').addEventListener('click', () => {
            // stale 的工具不再保存：server 已不存在该工具，勾了也拿不到
            const live = new Set(toolsPanel.tools.map((tool: any) => tool.name));
            const checked = [...toolsPanel.checked].filter((toolName: any) => live.has(toolName));
            const next = Object.assign({}, config);
            next.mcpServers = Object.assign({}, config.mcpServers);
            next.mcpServers[toolsPanel.name] = Object.assign({}, next.mcpServers[toolsPanel.name], {enabledTools: checked});
            void writeConfig(next);
        });
        syncCheckboxes();
        // 勾选联动
        panel.addEventListener('change', (e: any) => {
            const box = e.target.closest('input[data-mcp-tool]');
            if (!box) return;
            if (box.checked) toolsPanel.checked.add(box.dataset.mcpTool);
            else toolsPanel.checked.delete(box.dataset.mcpTool);
        });
    }

    function syncCheckboxes() {
        const panel = el.list && el.list.querySelector('#ai-opt-mcp-tools');
        if (!panel) return;
        for (const box of panel.querySelectorAll<HTMLInputElement>('input[data-mcp-tool]')) {
            box.checked = toolsPanel.checked.has(box.dataset.mcpTool);
        }
    }

    // ---- 列表交互（事件委托） ----

    function bindList() {
        if (!el.list) return;
        el.list.addEventListener('change', async (e: any) => {
            const toggle = e.target.closest('input[data-mcp-toggle]');
            if (!toggle) return;
            if (typeof backend.MCPSetServerEnabled !== 'function') return;
            const name = toggle.dataset.mcpToggle;
            const nextEnabled = toggle.checked;
            try {
                await backend.MCPSetServerEnabled(name, nextEnabled);
                // 独立 RPC 绕过 writeConfig，内存 config 不会自动更新；Go 事件到达时
                // renderAll 读的是旧 config，会把勾选打回。这里先同步再重绘，保证即时生效。
                config = mcpApplyServerEnabled(config, name, nextEnabled);
                renderList();
                renderToolsPanel(); // renderList 会清掉行内的工具面板，重新挂回
                onChanged();
            } catch (err) {
                flash('切换失败：' + String(((err as Error)?.message) || err), true);
                toggle.checked = !toggle.checked;
            }
        });
        el.list.addEventListener('click', (e: any) => {
            const lamp = e.target.closest('.ai-mcp-lamp');
            if (lamp) {
                const row = lamp.closest('.ai-mcp-server-row');
                const name = row && row.querySelector('.ai-mcp-server-name');
                if (name) {
                    openDiagName = openDiagName === name.textContent ? null : name.textContent;
                    renderList();
                }
                return;
            }
            const probe = e.target.closest('button[data-mcp-probe]');
            if (probe) return void runProbe(probe.dataset.mcpProbe, probe);
            const restart = e.target.closest('button[data-mcp-restart]');
            if (restart) {
                if (typeof backend.MCPRestartServer !== 'function') return;
                backend.MCPRestartServer(restart.dataset.mcpRestart).catch((err: any) => flash('重启失败：' + String(((err as Error)?.message) || err), true));
                return;
            }
            const toolsBtn = e.target.closest('button[data-mcp-tools]');
            if (toolsBtn) return void openToolsPanel(toolsBtn.dataset.mcpTools);
            const editBtn = e.target.closest('button[data-mcp-edit]');
            if (editBtn) {
                openServerEditor(editBtn.dataset.mcpEdit);
                return;
            }
            const removeBtn = e.target.closest('button[data-mcp-remove]');
            if (removeBtn) {
                const name = removeBtn.dataset.mcpRemove;
                confirmAction('删除服务器 ' + name + '？（配置将立即写盘，其进程停止）', () => {
                    const next = Object.assign({}, config);
                    next.mcpServers = Object.assign({}, config.mcpServers);
                    delete next.mcpServers[name];
                    void writeConfig(next);
                });
            }
        });
    }

    async function runProbe(name: any, button: any) {
        const resultHost = el.list?.querySelector('[data-mcp-probe-result="' + CSS.escape(name) + '"]');
        if (!resultHost || typeof backend.MCPProbeServer !== 'function') return;
        button.disabled = true;
        resultHost.textContent = '探测中…';
        try {
            const res = await backend.MCPProbeServer(name, config.mcpServers[name] || {command: ''});
            if (res.error) {
                resultHost.textContent = '失败（' + res.stage + '）：' + res.error + '；耗时 ' + res.durationMs + 'ms';
            } else {
                resultHost.textContent = '成功：' + res.toolCount + ' 个工具，耗时 ' + res.durationMs + 'ms' + (res.cleanupError ? '；' + res.cleanupError : '');
            }
        } catch (e) {
            resultHost.textContent = '探测失败：' + String(((e as Error)?.message) || e);
        }
        button.disabled = false;
    }

    function render() {
        void loadConfig().then(() => {
            renderAll();
        }).catch(() => {}); // loadConfig 失败已在面板内展示错误，这里不再重复 flash
    }

    bind();
    bindList();

    return {
        render,          // 设置页打开 / 配置变化时刷新（ai-panel refreshSettings 调）
        renderAll,       // Go 状态事件到达时轻量刷新状态灯
    };
}
