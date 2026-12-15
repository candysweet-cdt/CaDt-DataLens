// mcp_client.go：单个 MCP server 的连接桥——进程启动、initialize 握手、tools/list 分页、
// tools/call 转发与关闭确认。多 server 编排、世代交换与重连调度在 mcp_manager.go。
package mcp

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"desktopprobe/apppolicy"
)

const (
	mcpProtocolVersion = "2025-06-18" // 握手以 server 返回的版本为准，不硬拒
	mcpClientName      = "CaDt-DataLens"
	mcpMaxListPages    = 20        // 分页上限：游标死循环的 server 按截断处理，不挂死
	mcpMaxProbeTools   = 512       // 探测工具名上限：firehose server 不至于把面板撑爆
	mcpResultMaxBytes  = 256 << 10 // 单次调用结果截断：防一次查询打爆上下文
	// 允许直接进对话的结果图上限（原始字节）。前端对单张图的预算是 4 MiB 的 Base64（约 3 MiB
	// 原始数据），超了在那边也会被丢掉；这里先拦一道，超限的图照旧只在文本里给路径。
	mcpImageToModelMaxBytes = 3 << 20
	mcpWaitPipeDelay        = 3 * time.Second
	mcpCloseForceWait       = 3 * time.Second
	// mcpHTTPFailStreakLimit 远程 MCP 连续请求失败阈值：到点判定连接失效并触发重连
	// （HTTP 无进程可退，只能靠失败计数感知断线）。
	mcpHTTPFailStreakLimit = 3
)

type mcpToolAnnotations struct {
	ReadOnlyHint    *bool `json:"readOnlyHint,omitempty"`
	DestructiveHint *bool `json:"destructiveHint,omitempty"`
	OpenWorldHint   *bool `json:"openWorldHint,omitempty"`
}

// mcpRemoteTool 是 tools/list 返回的原始工具（raw 名），面向模型的公开名由 mcp_name.go 映射。
type RemoteTool struct {
	Name        string              `json:"name"`
	Description string              `json:"description,omitempty"`
	InputSchema json.RawMessage     `json:"inputSchema,omitempty"`
	Annotations *mcpToolAnnotations `json:"annotations,omitempty"`
}

// mcpCloseResult 把关闭语义拆成两个独立维度：传输关闭是否确认、清理是否出错。
// CloseConfirmed=false 意味着上次连接没关干净——必须阻止重连与替换连接，否则会叠两个实例。
type mcpCloseResult struct {
	CloseConfirmed bool
	CleanupError   string
}

type mcpStatus struct {
	State       string // closed | connecting | connected | reconnecting | failed
	Attempt     int
	MaxAttempt  int
	ToolCount   int
	NextRetryAt int64
	LastError   string
	Reason      string // failed 的原因：gave-up | reconnect-disabled | unclosed-generation
}

type mcpClient struct {
	desktopOwner string
	deps         Deps
	name         string // 本地配置键，namespace 的唯一来源
	cfg          MCPServerConfig

	// transport 是实际传输（stdio 子进程 / Streamable HTTP）。P2 起会话层不再直接碰
	// cmd / stdin / conn —— 那些是 stdio 的实现细节。
	transport clientTransport

	// 以下两字段仅为 stdio 兼容保留（测试与旧诊断读取）：stdio 时指向 stdioTransport 的
	// 同名资源；http 时为 nil。新代码请用 transport。
	stdin    io.WriteCloser
	waitDone chan struct{}

	// http 连接的「连续失败」计数：没有进程可退，用请求连续失败判定连接失效（P2 onLost 语义）。
	failStreak atomic.Int32

	onToolsChanged func()              // notifications/tools/list_changed 回调（manager 接线）
	onLost         func(reason string) // 连接失效（stdio 进程退出 / http 连续失败）
	closing        atomic.Bool         // 主动关闭标记：区分「我们关的」和「自己坏的」

	mu           sync.Mutex
	status       mcpStatus
	tools        map[string]RemoteTool // raw 名 → 工具（当前世代）
	serverName   string                // 远端 serverInfo.name，仅诊断展示，绝不作 namespace
	instructions string                // server 说明书：只展示给用户看，不注入系统提示
}

func newMCPClient(name string, cfg MCPServerConfig, deps Deps) *mcpClient {
	// 三个 spawn 点（连接、设置页测试连接、面板列工具）都经这里，自愈钩子放这一处，
	// 免得漏掉某条路径后「测试连接成功、实际启动失败」。http 不 spawn，钩子自然空转。
	if !cfg.isHTTP() {
		deps.prepareServer(cfg)
	}
	return &mcpClient{name: name, cfg: cfg, deps: deps, waitDone: make(chan struct{})}
}

// connect 建立传输并完成握手与工具清单拉取（启动预算内一并完成）。
// stdio：启动子进程；http：每消息一次 POST。失败返回错误；资源由调用方随后 close 清理。
func (c *mcpClient) connect(ctx context.Context) error {
	c.setStatus(func(s *mcpStatus) { s.State = "connecting" })

	if c.cfg.isHTTP() {
		h, err := newHTTPTransport(c.name, c.cfg, c.deps)
		if err != nil {
			return err
		}
		c.transport = h
	} else {
		st := newStdioTransport(c.name, c.cfg, c.deps)
		st.setOnCallbacks(c.onToolsChanged, c.onLost)
		c.transport = st
		// 兼容旧字段：测试与诊断读 client.stdin / waitDone。stdio start 后回填。
		if err := st.start(ctx); err != nil {
			return err
		}
		c.stdin = st.stdin
		if st.waitDone != nil {
			c.waitDone = st.waitDone
		}
	}
	// http 的 start 是空操作；统一在这里调一次，让两种传输的启动语义一致。
	if c.cfg.isHTTP() {
		if err := c.transport.start(ctx); err != nil {
			return err
		}
	}

	// 握手 + 工具清单共用启动预算
	hsCtx, hsCancel := context.WithTimeout(ctx, c.cfg.startupTimeout())
	defer hsCancel()

	// 双协议协商：http 传输在 start 里探测过 server/discover，探测成功即新协议
	// （2026-07-28：握手已删除，身份与版本由 discover 公布），跳过 initialize。
	if h, ok := c.transport.(*httpTransport); ok && h.isNegotiated() {
		info := h.discovered
		c.mu.Lock()
		c.serverName = info.ServerInfo.Name
		c.instructions = info.Instructions
		c.mu.Unlock()
		c.deps.logf("info", "MCP %s 协商到新协议（%s，server=%s）", c.name, h.protocolVersion(), info.ServerInfo.Name)
	} else {
		initParams := map[string]any{
			"protocolVersion": mcpProtocolVersion,
			"capabilities":    map[string]any{}, // 不声明 sampling/roots/elicitation，server 就不会发反向请求
			"clientInfo": map[string]any{
				"name":    mcpClientName,
				"version": strings.TrimPrefix(c.deps.Version, "v"),
			},
		}
		raw, err := c.transport.call(hsCtx, "initialize", initParams)
		if err != nil {
			return fmt.Errorf("initialize 失败：%w", err)
		}
		var initResp struct {
			ProtocolVersion string `json:"protocolVersion"`
			ServerInfo      struct {
				Name string `json:"name"`
			} `json:"serverInfo"`
			Instructions string `json:"instructions"`
		}
		_ = json.Unmarshal(raw, &initResp) // 容错：诊断字段解析失败不阻塞连接
		// 协议版本以 server 返回的为准，回带给后续请求（http 的 MCP-Protocol-Version 头）。
		if setter, ok := c.transport.(interface{ setProtocolVersion(string) }); ok && initResp.ProtocolVersion != "" {
			setter.setProtocolVersion(initResp.ProtocolVersion)
		}
		c.mu.Lock()
		c.serverName = initResp.ServerInfo.Name
		c.instructions = initResp.Instructions
		c.mu.Unlock()

		if err := c.transport.notify(hsCtx, "notifications/initialized", map[string]any{}); err != nil {
			return fmt.Errorf("发送 initialized 通知失败：%w", err)
		}
	}

	tools, err := c.listTools(hsCtx)
	if err != nil {
		return err
	}
	c.mu.Lock()
	c.tools = tools
	c.mu.Unlock()
	c.setStatus(func(s *mcpStatus) {
		s.State = "connected"
		s.ToolCount = len(tools)
		s.LastError = ""
	})
	return nil
}

// listTools 分页拉完整工具清单；同一 server 重复列出同一原始名 → 整个列表判为无效。
func (c *mcpClient) listTools(ctx context.Context) (map[string]RemoteTool, error) {
	tools := map[string]RemoteTool{}
	cursor := ""
	for page := 0; ; page++ {
		if page >= mcpMaxListPages {
			c.deps.logf("warn", "MCP %s tools/list 超过 %d 页，按截断处理", c.name, mcpMaxListPages)
			break
		}
		params := map[string]any{}
		if cursor != "" {
			params["cursor"] = cursor
		}
		raw, err := c.transport.call(ctx, "tools/list", params)
		if err != nil {
			return nil, fmt.Errorf("tools/list 失败：%w", err)
		}
		var pageResp struct {
			Tools      []RemoteTool `json:"tools"`
			NextCursor string       `json:"nextCursor"`
		}
		if err := json.Unmarshal(raw, &pageResp); err != nil {
			return nil, fmt.Errorf("tools/list 响应解析失败：%w", err)
		}
		for _, t := range pageResp.Tools {
			if t.Name == "" {
				return nil, errors.New("tools/list 返回了空工具名")
			}
			if _, dup := tools[t.Name]; dup {
				return nil, fmt.Errorf("tools/list 重复列出工具 %q：整个列表判为无效", t.Name)
			}
			tools[t.Name] = t
		}
		if pageResp.NextCursor == "" {
			break
		}
		cursor = pageResp.NextCursor
	}
	return tools, nil
}

func (c *mcpClient) onNotification(msg *rpcMessage) {
	if msg.Method == "notifications/tools/list_changed" && c.onToolsChanged != nil {
		c.onToolsChanged()
	}
}

type CallResult struct {
	DesktopReview *apppolicy.Review `json:"desktopReview,omitempty"`
	AppStatus     string            `json:"appStatus,omitempty"`
	AppSaved      bool              `json:"appSaved,omitempty"`
	confirmedApp  string
	Text          string `json:"text"`
	IsError       bool   `json:"isError"`
	// Image 是结果里落了地、且宿主判定可以直接给模型看的那张图（判定在 Deps.ImageToModel）；
	// 没有图、或宿主没放行时为空，前端照旧只拿文本里的路径。
	Image *ImageRef `json:"image,omitempty"`
}

// ImageRef 是一张已落地的结果图。Path / Mime / Bytes 与落盘文件一致；Note 是它在 Text 里
// 那条提示的原文——附了图就把它换成一句更短的说明，模型不会再多调一次 read_image。
type ImageRef struct {
	Path  string `json:"path"`
	Mime  string `json:"mime"`
	Bytes int    `json:"bytes"`
	Note  string `json:"note"`
}

// saveImageContent 把一条 image content 落地，返回给模型看的文本与落地信息（没落地成功为 nil）。
// 抽成函数是为了能测三态：落地成功 / saver 报错 / 无内容。
func (c *mcpClient) saveImageContent(mime, dataBase64 string) (string, *ImageRef) {
	if dataBase64 == "" {
		return fmt.Sprintf("[image: %s，内容为空]", mime), nil
	}
	raw, err := base64.StdEncoding.DecodeString(dataBase64)
	if err == nil {
		if path, saveErr := c.deps.imageSaver()(mime, raw); saveErr == nil && path != "" {
			note := fmt.Sprintf("[image 已保存：%s（用 read_image 查看这张图；%s，%d KB）]", path, mime, len(raw)/1024)
			return note, &ImageRef{Path: path, Mime: mime, Bytes: len(raw), Note: note}
		}
	}
	return fmt.Sprintf("[image: %s，base64 %d 字符（未能落地为文件，无法查看画面）]", mime, len(dataBase64)), nil
}

func (c *mcpClient) formatImageContent(mime, dataBase64 string) string {
	text, _ := c.saveImageContent(mime, dataBase64)
	return text
}

// imageRefToModel 判断一张落了地的图能否进 CallResult.Image：只收 image/*，且不超过单图预算。
func imageRefToModel(ref *ImageRef) bool {
	return ref != nil && strings.HasPrefix(ref.Mime, "image/") && ref.Bytes <= mcpImageToModelMaxBytes
}

// callTool 转发一次工具调用（只发原始名，公开名绝不发给 server）。
// RPC 层错误返回 error；server 侧的业务失败走 IsError（isError 结果不当异常）。
// keepImage 为真时把结果里第一张落了地的 image/* 图放进 CallResult.Image。
func (c *mcpClient) callTool(ctx context.Context, rawName string, args json.RawMessage, keepImage bool) (CallResult, error) {
	if len(args) == 0 {
		args = json.RawMessage("{}")
	}
	params := map[string]any{"name": rawName, "arguments": json.RawMessage(args)}
	meta := map[string]any{}
	if st, ok := c.transport.(*stdioTransport); ok && st.overlay.Load() != nil {
		meta["cadt/hostOverlay"] = true
	}
	reviewing := false
	if req, ok := ctx.Value(appRequestKey{}).(*apppolicy.Request); ok && IsDesktopWorker(c.cfg) {
		meta["cadt/desktopApps"] = req
		reviewing = true
	}
	if len(meta) > 0 {
		params["_meta"] = meta
	}
	callCtx, cancel := context.WithTimeout(ctx, c.cfg.callTimeout())
	defer cancel()
	raw, err := c.transport.call(callCtx, "tools/call", params)
	if err != nil {
		// http 没有进程可退：连续失败到阈值才判定连接失效（stdio 靠进程退出触发 onLost）。
		if c.cfg.isHTTP() && !c.closing.Load() {
			if c.failStreak.Add(1) >= mcpHTTPFailStreakLimit && c.onLost != nil {
				go c.onLost("远程 MCP 连续请求失败")
			}
		}
		return CallResult{}, err
	}
	c.failStreak.Store(0)
	var resp struct {
		DesktopReview *apppolicy.Review `json:"desktopReview"`
		ConfirmedApp  string            `json:"confirmedApp"`
		Content       []struct {
			Type     string `json:"type"`
			Text     string `json:"text"`
			MimeType string `json:"mimeType"`
			Data     string `json:"data"`
		} `json:"content"`
		IsError bool `json:"isError"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return CallResult{}, fmt.Errorf("tools/call 响应解析失败：%w", err)
	}
	var b strings.Builder
	var image *ImageRef
	for _, item := range resp.Content {
		if b.Len() > 0 {
			b.WriteString("\n")
		}
		switch item.Type {
		case "", "text":
			b.WriteString(item.Text)
		case "image":
			text, ref := c.saveImageContent(item.MimeType, item.Data)
			b.WriteString(text)
			// 只认第一张：Screenshot / Snapshot 一次只返回一张，多张时取哪张都说不清，宁可不给。
			if keepImage && image == nil && imageRefToModel(ref) {
				image = ref
			}
		case "audio":
			b.WriteString(fmt.Sprintf("[audio: %s，base64 %d 字符]", item.MimeType, len(item.Data)))
		default:
			b.WriteString(fmt.Sprintf("[%s 内容略]", item.Type))
		}
	}
	result := CallResult{Text: mcpTruncateText(b.String(), mcpResultMaxBytes), IsError: resp.IsError, Image: image}
	if reviewing {
		result.DesktopReview = resp.DesktopReview
		result.confirmedApp = resp.ConfirmedApp
	}
	return result, nil
}

// CallTool 转发一次工具调用；结果里的图只在文本里给路径（模型自己调 read_image）。
func (c *mcpClient) CallTool(ctx context.Context, rawName string, args json.RawMessage) (CallResult, error) {
	return c.callTool(ctx, rawName, args, false)
}

// CallToolWithImage 同 CallTool，另把结果里落了地的第一张图放进 CallResult.Image（见 Deps.ImageToModel）。
func (c *mcpClient) CallToolWithImage(ctx context.Context, rawName string, args json.RawMessage) (CallResult, error) {
	return c.callTool(ctx, rawName, args, true)
}

// mcpTruncateText 按字节截断但不截断 UTF-8 码点，并注明截断。
func mcpTruncateText(s string, max int) string {
	if len(s) <= max {
		return s
	}
	return mcpTruncateUTF8(s, max) + "\n…（结果超过 256 KB 已截断）"
}

// mcpTruncateUTF8 按字节上限截断字符串，回退到码点边界。
func mcpTruncateUTF8(s string, max int) string {
	if len(s) <= max {
		return s
	}
	cut := s[:max]
	for len(cut) > 0 && !utf8.ValidString(cut) {
		cut = cut[:len(cut)-1]
	}
	return cut
}

// close 关闭连接。stdio 先走优雅路径（stdin EOF）超预算再强制杀整棵树；http 无进程。
// CloseConfirmed=false 是硬信号：调用方必须阻止重连与替换连接。
func (c *mcpClient) close() mcpCloseResult {
	c.closing.Store(true)
	if c.transport == nil {
		return mcpCloseResult{CloseConfirmed: true}
	}
	return c.transport.close()
}

func (c *mcpClient) shutdownAll() {
	if c.transport != nil {
		if t, ok := c.transport.(interface{ shutdown() }); ok {
			t.shutdown()
		}
	}
	c.setStatus(func(s *mcpStatus) { s.State = "closed" })
}

func (c *mcpClient) setStatus(mutate func(*mcpStatus)) {
	c.mu.Lock()
	defer c.mu.Unlock()
	mutate(&c.status)
}

func (c *mcpClient) snapshotStatus() mcpStatus {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.status
}

func (c *mcpClient) currentTools() map[string]RemoteTool {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make(map[string]RemoteTool, len(c.tools))
	for k, v := range c.tools {
		out[k] = v
	}
	return out
}

// mcpProbeResult 探测结果。durationMs 不含清理时间——用户关心「多快能连上」。
type ProbeResult struct {
	Stage          string   `json:"stage"` // connect | list（空 = 成功）
	Error          string   `json:"error,omitempty"`
	Tools          []string `json:"tools,omitempty"`
	ToolCount      int      `json:"toolCount"`
	DurationMs     int64    `json:"durationMs"`
	CloseConfirmed bool     `json:"closeConfirmed"`
	CleanupError   string   `json:"cleanupError,omitempty"`
}

// mcpProbeServer 探测（设置页「测试连接」用）：总预算 10s，独立临时进程，只读——
// 不注册工具、不预留 namespace、绝不触碰活动实例。失败分阶段，用户能区分
// 「连不上」和「连上了但列不出工具」。
func ProbeServer(ctx context.Context, name string, cfg MCPServerConfig, deps Deps) ProbeResult {
	const budget = 10 * time.Second
	startedAt := time.Now()
	probeCtx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()

	client := newMCPClient(name, cfg, deps)
	res := ProbeResult{}
	finish := func(stage, errText string) ProbeResult {
		cr := client.close()
		res.Stage = stage
		res.Error = errText
		res.DurationMs = time.Since(startedAt).Milliseconds()
		res.CloseConfirmed = cr.CloseConfirmed
		res.CleanupError = cr.CleanupError
		return res
	}

	if err := client.connect(probeCtx); err != nil {
		return finish("connect", err.Error())
	}
	tools := client.currentTools()
	names := make([]string, 0, len(tools))
	for n := range tools {
		names = append(names, n)
	}
	sort.Strings(names)
	if len(names) > mcpMaxProbeTools {
		names = names[:mcpMaxProbeTools]
	}
	res.Tools = names
	res.ToolCount = len(tools)
	return finish("", "")
}
