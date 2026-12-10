// mcp_transport.go：MCP 客户端传输抽象——把「怎么把一条 JSON-RPC 消息送出去」从
// 会话层（握手 / tools/list / tools/call）里剥离出来。
//
// 背景：v1 只有 stdio，`mcpClient.connect` 直接 spawn 子进程、写 stdin 读 stdout。
// P2 要接 Streamable HTTP（远程），两种传输的「东西」完全不同——一个是有 PID/Job 的
// 子进程，一个是无状态 HTTP 端点——但**上层会话语义完全一样**（initialize → tools/list
// → tools/call，同一条 JSON-RPC）。所以抽一个只关心 RPC 读写的接口，上行会话代码不动。
//
// 刻意不把「进程」概念塞进接口：HTTP 没有进程、没有 stdin、没有 stderr 环形缓冲。
// 这些是 stdio 的实现细节，`mcpClient` 只认 transport.call / notify / close。
//
// close 返回 mcpCloseResult（而不是 error）：CloseConfirmed=false 是硬信号——
// 上层据此阻止替换 / 重连（叠两个实例的后果不可逆）。HTTP 无进程，永远 confirmed。
package mcp

import (
	"context"
	"encoding/json"
)

type clientTransport interface {
	// start 建立连接（stdio 启动子进程；http 只做一次能力探测 / 就绪检查）。
	start(ctx context.Context) error
	// call 发一条请求并等响应；ctx 取消即中止。
	call(ctx context.Context, method string, params any) (json.RawMessage, error)
	// notify 发一条通知，不等响应。
	notify(ctx context.Context, method string, params any) error
	// close 收口；CloseConfirmed=false 表示连接可能没关干净，上层必须阻止重连。
	close() mcpCloseResult
	// protocolVersion 协商后的协议版本（server 在 initialize 里回的）；空 = 未协商。
	protocolVersion() string
}
