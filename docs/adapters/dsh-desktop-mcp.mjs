// dsh-desktop-mcp.mjs：连接 DSH Desktop Host 插件的本机 MCP 端点。
// 连接信息从插件发现文件读取。失败后重建连接，工具调用由适配器决定是否重试。
import {readFile} from 'node:fs/promises';

const PROTOCOL = '2025-03-26';

export async function connectDshDesktop(discoveryPath) {
    let record;
    try {
        record = JSON.parse(await readFile(discoveryPath, 'utf8'));
    } catch {
        throw new Error('无法读取 DSH MCP 发现文件，请先在 DSH Desktop 启用 dsh-mcp-bridge-server。');
    }
    let endpoint;
    try { endpoint = new URL(record.url); } catch { throw new Error('DSH MCP 端点格式无效。'); }
    if (record.running !== true || endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1'
        || !endpoint.port || endpoint.pathname !== '/mcp' || endpoint.username || endpoint.password
        || endpoint.search || endpoint.hash || !/^[0-9a-f]{16,}$/i.test(record.token ?? '')) {
        throw new Error('DSH MCP 发现记录无效或插件已经停止。');
    }

    let transportId;
    let sequence = 0;
    let protocol = PROTOCOL;
    async function rpc(method, params = {}, notification = false) {
        const request = {jsonrpc: '2.0', method, params, ...(notification ? {} : {id: ++sequence})};
        const response = await fetch(endpoint, {
            method: 'POST', body: JSON.stringify(request), signal: AbortSignal.timeout(10_000), redirect: 'error',
            headers: {
                Authorization: 'Bearer ' + record.token,
                Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
                'MCP-Protocol-Version': protocol,
                ...(transportId ? {'MCP-Session-Id': transportId} : {}),
            },
        });
        if (!response.ok) throw new Error(`DSH MCP ${method} HTTP ${response.status}`);
        transportId ??= response.headers.get('mcp-session-id');
        if (notification) return;
        const body = await response.text();
        const events = response.headers.get('content-type')?.includes('text/event-stream')
            ? body.split(/\r?\n\r?\n/).map(frame => frame.split(/\r?\n/)
                .filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')).filter(Boolean)
            : [body];
        const result = events.map(frame => JSON.parse(frame)).find(frame => frame.id === request.id);
        if (!result || result.error) throw new Error(`DSH MCP ${method} 未返回结果（${result?.error?.code ?? 'invalid-response'}）`);
        return result.result;
    }

    const initialized = await rpc('initialize', {
        protocolVersion: PROTOCOL, capabilities: {}, clientInfo: {name: 'cadt-dsh-desktop', version: '1'},
    });
    protocol = initialized.protocolVersion;
    await rpc('notifications/initialized', {}, true);
    return async (name, args) => {
        const result = await rpc('tools/call', {name, arguments: args});
        const value = result.structuredContent ?? JSON.parse(result.content.find(part => part.type === 'text').text);
        if (result.isError) throw new Error(`${name} 失败（${value.code ?? value.error?.code ?? 'tool-error'}）`);
        return value;
    };
}
