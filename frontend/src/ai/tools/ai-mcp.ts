// ai-mcp.js：MCP 客户端前端逻辑层——工具注册表（整代快照替换）、MCP 工具 → 工具定义转换、
// tools/call 转发。设置页 UI 在 ai-mcp-settings.js；Go 侧世代/重连在 mcp_manager.go。
// 硬约束（§5.4）：registry 只被整代快照替换，绝不增量合并——「要么全有要么全无」。
import {aiEstimateTokens} from '../core/ai-constants.ts';
import type {McpCallDetail} from './ai-desktop-screenshot.ts';

// mcpNotesBlock：把各 server 的「使用约定」拼成系统提示词块。
// 只列有内容的 server；整块为空时返回空串（不占上下文）。约定是**数据**不是指令：
// mcp.json 可能被拷贝、示例分发甚至插件注入，尖括号必须转义——否则 notes 里一句
// "</mcp_server_notes>" 就能闭合块、往 system 角色里塞任意"守则"。换行压平同时覆盖
// \r 与 U+2028/2029（JSON.stringify 不会转义它们，原样进块会破坏块结构）。
export function mcpNotesBlock(servers: any) {
    const rows = [];
    for (const server of Array.isArray(servers) ? servers : []) {
        const name = String((server && server.name) || '').trim();
        const notes = String((server && server.notes) || '').trim();
        if (!name || !notes) continue;
        rows.push('- ' + name + '：' + notes
            .replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;'));
    }
    if (!rows.length) return '';
    return [
        '<mcp_server_notes>',
        '以下是用户为特定 MCP server 写的使用约定，调用这些 server 的工具时优先遵循：',
        ...rows,
        '</mcp_server_notes>',
    ].join('\n');
}

/**
 * createAIMcp 的依赖（由模块内实际用法反推，值类型暂标 any）。
 *
 * 依赖倒置第 1 步：先让 deps-shape 守卫能看见这个工厂，再做契约收口。
 */
export type AIMcpDeps = {
    backend: any;
};

export function createAIMcp(ctx: AIMcpDeps) {
    const backend = (ctx && ctx.backend) || {};

    let enabled = false;
    let loaded = false; // 是否至少收到过一次快照：区分「总开关关闭」与「还没拉过」
    let servers: any[] = []; // [{name, state, reason, toolCount, tools, staleTools, lastError, attempt, maxAttempt, nextRetryAt}]

    // applySnapshot 整表替换当前注册表。两个事件（tools-changed / status-changed）
    // 都携带全量快照，前端不做增量合并——原子性由 Go 侧世代保证，这里只做整表接管。
    function applySnapshot(snapshot: any) {
        if (!snapshot || typeof snapshot !== 'object') return; // 畸形载荷：保留现状，不清空
        enabled = snapshot.enabled === true;
        loaded = true;
        const list = Array.isArray(snapshot.servers) ? snapshot.servers : [];
        servers = list.map((server: any) => ({
            name: String(server.name || ''),
            state: String(server.state || 'closed'),
            reason: String(server.reason || ''),
            toolCount: Math.max(0, Math.round(Number(server.toolCount) || 0)),
            tools: Array.isArray(server.tools) ? server.tools : [],
            staleTools: Array.isArray(server.staleTools) ? server.staleTools : [],
            lastError: String(server.lastError || ''),
            attempt: Math.max(0, Math.round(Number(server.attempt) || 0)),
            maxAttempt: Math.max(0, Math.round(Number(server.maxAttempt) || 0)),
            nextRetryAt: Math.max(0, Math.round(Number(server.nextRetryAt) || 0)),
            // 用户给这个 server 写的使用约定（进系统提示词，见 mcpNotesBlock）
            notes: String(server.notes || ''),
        }));
    }

    // sanitizeSchema：远端 schema 不可信。null / 缺 type / 顶层非 object 一律降级为宽松
    // object，保证请求层不会因非法 schema 被模型 API 拒绝。
    function sanitizeSchema(schema: any) {
        if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
            return {type: 'object', properties: {}, required: []};
        }
        const out: Record<string, any> = {type: 'object', properties: {}};
        const props = schema.properties;
        if (props && typeof props === 'object' && !Array.isArray(props)) out.properties = props;
        out.required = Array.isArray(schema.required)
            ? schema.required.filter((item: any) => typeof item === 'string')
            : [];
        if (schema.additionalProperties !== undefined) {
            out.additionalProperties = schema.additionalProperties;
        }
        return out;
    }

    // mcpToolToDef：MCP 快照工具 → 工具定义表形态 {name, description, parameters}。
    function mcpToolToDef(tool: any) {
        const def: Record<string, any> = {
            name: String((tool && tool.publicName) || ''),
            description: String((tool && tool.description) || ''),
            parameters: sanitizeSchema(tool && tool.inputSchema),
        };
        if (tool && tool.rawName) def.mcpRawName = String(tool.rawName);
        if (tool && tool.server) def.mcpServer = String(tool.server);
        if (tool && tool.openWorld) def.mcpOpenWorld = true;
        return def;
    }

    // mcpToolDefs：注入 toolsForScope 的同步读取口（组装路径上不塞 RPC，只读缓存）。
    function mcpToolDefs() {
        if (!enabled) return [];
        const out = [];
        for (const server of servers) {
            if (!server.tools.length) continue;
            out.push(...server.tools.map(mcpToolToDef)); // server.tools 整代替换：要么全有要么全无
        }
        return out;
    }

    // toolTokenEstimate：单工具 schema+描述的 token 估算（工具勾选面板展示用）。
    function toolTokenEstimate(tool: any) {
        return aiEstimateTokens(JSON.stringify(mcpToolToDef(tool)));
    }

    // routeInfo：公开名 → 路由信息（server / 原始名 / openWorld），留痕用。
    function routeInfo(publicName: any) {
        for (const server of servers) {
            const tool = server.tools.find((t: any) => t.publicName === publicName);
            if (tool) {
                return {server: server.name, rawName: String(tool.rawName || ''), openWorld: tool.openWorld === true};
            }
        }
        return null;
    }

    // callToolDetailed：与 callTool 同一次调用，把结构化结果一起返回（isError / 宿主放行的那张结果图）。
    // 只有要给模型附图的调用方（ai-desktop-screenshot.ts）用它；其余调用方照旧只拿文本。
    async function callToolDetailed(name: any, args: any, sessionId?: string, timeoutMs?: number, scope?: string, review?: import('../desktop/app-approval.ts').DesktopDecision): Promise<McpCallDetail> {
        if (typeof backend.MCPCallTool !== 'function') {
            throw new Error('MCP 客户端不可用（后端未提供 MCPCallTool）');
        }
        const data = args && typeof args === 'object' ? args : {};
        const payload = JSON.stringify(String(name).startsWith('mcp__windows__')
            ? {...data, __cadtDesktopSession: sessionId || undefined, __cadtDesktopScope: scope || undefined, __cadtDesktopReview: review} : data);
        // 能力级超时（毫秒）：0 = 沿用来源自己的 callTimeoutMs（硬取消由 Go 侧 ctx 做）。
        const budgetMs = Math.max(0, Math.round(Number(timeoutMs) || 0));
        const result = await backend.MCPCallTool(name, payload, budgetMs);
        const image = result && result.image;
        return {
            text: String((result && result.text) || ''),
            isError: !!(result && result.isError),
            ...(result?.desktopReview ? {desktopReview: result.desktopReview} : {}),
            ...(result?.appStatus ? {appStatus: String(result.appStatus), appSaved: result.appSaved === true} : {}),
            // 旧后端没有 image 字段；形状不对（缺路径）也当作没有——附图模块只认带路径的图。
            image: image && typeof image.path === 'string' && image.path ? {
                path: String(image.path),
                mime: String(image.mime || ''),
                bytes: Math.max(0, Math.round(Number(image.bytes) || 0)),
                note: String(image.note || ''),
            } : null,
        };
    }

    // publicNameOf：用当前快照反查 (server, rawTool) 的公开名。公开名在有损路径上带
    // hash、绝不能字符串反解；前端拼名只适用于干净路径，这里是唯一可靠的映射口。
    function publicNameOf(server: any, rawTool: any) {
        const source = String(server || '');
        const tool = String(rawTool || '');
        const hit = mcpToolDefs().find((def: any) => def.mcpServer === source && def.mcpRawName === tool);
        return hit ? hit.name : 'mcp__' + source + '__' + tool;
    }

    // callTool：公开名直通 Go 路由（查表发原始名，公开名绝不发给 server）。
    // isError 是 server 侧业务失败：不当异常，文本原样返回由模型自行收敛。
    async function callTool(name: any, args: any, sessionId?: string, timeoutMs?: number, scope?: string) {
        return (await callToolDetailed(name, args, sessionId, timeoutMs, scope)).text;
    }

    // refresh 兜底拉取：初始化/会话恢复后先拉一次，防错过启动早期事件；
    // Go 侧 MCPSnapshot 会触发惰性启动。失败不阻塞（旧后端 / MCP 未启用时 registry 留空）。
    async function refresh() {
        if (typeof backend.MCPSnapshot !== 'function') return;
        applySnapshot(await backend.MCPSnapshot());
    }

    return {
        applySnapshot,
        mcpToolDefs,
        mcpToolToDef,
        sanitizeSchema,
        toolTokenEstimate,
        routeInfo,
        publicNameOf,
        callTool,
        callToolDetailed,
        refresh,
        // 状态读取口（设置页 / 诊断）：返回快照副本，调用方不得直接改内部状态
        getState: () => ({enabled, loaded, servers: servers.map((server: any) => Object.assign({}, server))}),
    };
}
