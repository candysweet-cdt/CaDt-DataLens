// capability.go：按外部工具的能力槽直接调用一个后端——不经 AI 会话、不走审批卡、不写会话留痕。
//
// 给「用户亲自点的功能」用：截图工具条上的「文字识别」。点那一下就是这一次的授权，所以口径是：
//   - 只调槽里配置的后端（tools.json 的 capabilities.<能力>.backends），别的一概不碰；
//   - Label 给出后端的可读名，界面必须写明「发给谁」（图 / 文本会出本机，可能按页计费）；
//   - 每次 Run 现读配置、不缓存：用户刚改了绑定立刻生效。
//
// 引擎不认识 MCP：读配置、列工具、调工具都经 New(Deps) 注入（internal/mcp 由根壳接）。
// 与前端 AI 那条链（ai/tools/ai-external-tool-exec.ts）的差别只在审批：那边的入参来自模型、
// 要弹卡；这边是用户自己点的按钮，没有「替别人做决定」的问题。
package capability

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"datalens/internal/toolconfig"
)

// Tool 是一个此刻可调的 MCP 工具：公开名用来调，来源与原始名用来和槽里的后端对上。
type Tool struct {
	PublicName string
	Server     string
	RawName    string
}

// Deps 是宿主注入的依赖；必需项在 New 里查，缺了直接 panic（Go 的零值能编译通过，漏注入只会在运行期静默失效）。
type Deps struct {
	Logf func(format string, args ...any)
	// ReadConfig 读 tools.json 的当前内容（v3：sources + capabilities）。
	ReadConfig func() (toolconfig.Config, error)
	// Tools 列出此刻可调的 MCP 工具（会触发惰性启动；没连上的来源不在里面）。
	Tools func() ([]Tool, error)
	// Call 调一个 MCP 工具，返回它的文本；工具自报的 isError 由宿主折成 error。
	Call func(ctx context.Context, publicName string, args json.RawMessage) (string, error)
	// Now / Sleep 给测试替身用（缺省用真实时钟）。
	Now   func() time.Time
	Sleep func(ctx context.Context, d time.Duration) bool
}

// Result 是一次调用的结果。
type Result struct {
	// Text 是后端返回的可读部分（HTTP 工具桥的 JSON 已经拆出 text）。
	Text string
	// Backend 是实际用的后端（「来源/工具」），界面提示用。
	Backend string
}

var (
	// ErrNotConfigured 这个能力槽没有配置后端。
	ErrNotConfigured = errors.New("没有为这项能力配置外部工具（应用页面 → 外部工具）")
	// ErrNoBuiltin 槽里只有内置实现：内置后端由各功能的执行体自己跑，不走这条直调链。
	ErrNoBuiltin = errors.New("这项能力配置的是内置实现，不能直接调用外部工具")
)

const (
	// defaultTimeout 是槽没显式配超时时的预算（与前端 EXTERNAL_CAPABILITY_DEFAULT_TIMEOUT_MS 的 OCR / TTS 档一致）。
	defaultTimeout = 120 * time.Second
	// readyPoll / readyWait：首次用某个来源时它才惰性启动，tools/list 要一点时间；最多等这么久。
	readyPoll = 200 * time.Millisecond
	readyWait = 10 * time.Second
	// inputKeyCap 是入参键的数量上限：入参由宿主代码给，正常只有几个；多到这个数说明调用方拼错了。
	inputKeyCap = 32
)

// Runner 按能力槽调用后端。零状态：所有方法可从任意 goroutine 调用。
type Runner struct {
	deps Deps
}

// New 构造调用器，必需依赖缺失即 panic。
func New(deps Deps) *Runner {
	for name, ok := range map[string]bool{
		"Logf": deps.Logf != nil, "ReadConfig": deps.ReadConfig != nil, "Tools": deps.Tools != nil, "Call": deps.Call != nil,
	} {
		if !ok {
			panic("capability.New：缺少必需依赖 " + name)
		}
	}
	if deps.Now == nil {
		deps.Now = time.Now
	}
	if deps.Sleep == nil {
		deps.Sleep = sleepCtx
	}
	return &Runner{deps: deps}
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func (r *Runner) logf(format string, args ...any) {
	r.deps.Logf("capability: "+format, args...)
}

// backendLabel 是后端的可读名：MCP 后端「来源/工具」，内置后端「内置 <名字>」。
func backendLabel(b toolconfig.Backend) string {
	if b.Builtin != "" {
		return "内置 " + b.Builtin
	}
	return b.Source + "/" + b.Tool
}

// Label 给出某能力槽第一个后端的可读名；没配置后端返回空串。只看配置，不探测服务器是否连着
// （连没连上要等惰性启动，给界面算可用性时等不起）——调用时连不上会在 Run 里报出来。
func (r *Runner) Label(capability string) string {
	return r.Slot(capability, "").Label
}

// BackendInfo 是能力槽里一个后端的对外描述：Name 是槽内唯一的后端名（设置里用它记「选了哪一家」），
// Label 是可读名（「来源/工具」或「内置 <名字>」）。
type BackendInfo struct {
	Name  string
	Label string
}

// SlotInfo 是一个能力槽在「指名了哪一家」之后的现状。
type SlotInfo struct {
	// Choice 是落定后的后端名：prefer 在槽里就是它，否则是槽里的第一个；空 = 槽里没有后端。
	Choice string
	// Label 是 Choice 的可读名；空 = 槽里没有后端。
	Label string
	// Backends 是槽里的全部后端，按槽内顺序（设置页下拉的选项）。
	Backends []BackendInfo
}

// Slot 按配置算出一个能力槽的现状：prefer 是界面上选中的后端名（空 = 不指定，用槽里的第一个）。
// 只看配置，不探测连接。给「用户在设置里挑用哪一家」的功能用（截图的文字识别）。
func (r *Runner) Slot(capability, prefer string) SlotInfo {
	cfg, err := r.deps.ReadConfig()
	if err != nil {
		r.logf("读外部工具配置失败：%v", err)
		return SlotInfo{}
	}
	backends := cfg.BackendsOf(capability)
	if len(backends) == 0 {
		return SlotInfo{}
	}
	info := SlotInfo{Choice: backends[0].Name, Label: backendLabel(backends[0])}
	for _, backend := range backends {
		if backend.Name == prefer {
			info.Choice, info.Label = backend.Name, backendLabel(backend)
			break
		}
	}
	info.Backends = make([]BackendInfo, 0, len(backends))
	for _, backend := range backends {
		info.Backends = append(info.Backends, BackendInfo{Name: backend.Name, Label: backendLabel(backend)})
	}
	return info
}

// Run 按槽里的顺序调用后端，返回第一个成功的结果。input 是规范入参（键是规范名；后端配置的
// rename 把它映射到远端字段，extra 追加固定字段）。单选模式（autoFallback 关，默认）只用第一个
// 可用的后端，失败直接报错；回退模式失败沿列表往后切，每个后端最多一次。
func (r *Runner) Run(ctx context.Context, capability string, input map[string]any) (Result, error) {
	return r.RunBackend(ctx, capability, "", input)
}

// RunBackend 同 Run，但先试 prefer 指名的后端（槽内的后端名；空 = 不指定）。用户在界面上选了
// 「用哪一家」时走这条：选中的排在最前，其余保持原顺序——自动回退开着时仍会沿它们往后切。
func (r *Runner) RunBackend(ctx context.Context, capability, prefer string, input map[string]any) (Result, error) {
	cfg, err := r.deps.ReadConfig()
	if err != nil {
		return Result{}, fmt.Errorf("读外部工具配置失败: %w", err)
	}
	key := strings.ToLower(strings.TrimSpace(capability))
	slot, ok := toolconfig.Normalize(cfg).Capabilities[key]
	if !ok || len(slot.Backends) == 0 {
		return Result{}, fmt.Errorf("%w：%s", ErrNotConfigured, capabilityName(key))
	}
	backends := preferFirst(slot.Backends, strings.TrimSpace(prefer))
	if len(input) > inputKeyCap {
		return Result{}, errors.New("调用参数过多")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if timeout := timeoutOf(slot.TimeoutMs); timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}
	// 只有内置后端的槽不用等外部工具（它们根本不走这条链），直接进循环报出来。
	tools := []Tool(nil)
	if anyRemote(backends) {
		if tools, err = r.waitTools(ctx, backends); err != nil {
			return Result{}, err
		}
	}
	var failures []string
	for _, backend := range backends {
		if backend.Builtin != "" {
			failures = append(failures, backendLabel(backend)+"：内置实现不走外部工具调用")
		} else {
			tool, found := toolFor(tools, backend)
			if !found {
				failures = append(failures, backendLabel(backend)+"：不可用（来源被禁用或未连接，或工具未勾选）")
			} else {
				r.logf("调用 %s（%s）", capability, backendLabel(backend))
				text, callErr := r.deps.Call(ctx, tool.PublicName, backendArgs(backend, input))
				if callErr == nil {
					// 工具桥用 {ok:false, error} 报上游失败（不一定带 isError）：折成错误，别把这段 JSON 当结果。
					var plain string
					if plain, callErr = readable(text); callErr == nil {
						return Result{Text: plain, Backend: backendLabel(backend)}, nil
					}
				}
				failures = append(failures, backendLabel(backend)+"："+callErr.Error())
			}
		}
		if !slot.AutoFallback {
			break
		}
		r.logf("后端失败，改试下一个：%s", failures[len(failures)-1])
	}
	errText := strings.Join(failures, "；")
	if len(failures) > 1 && errors.Is(ctx.Err(), context.DeadlineExceeded) {
		// 超时是整条链共用的预算：到点了后面的后端根本没机会跑，别报成一串「失败」。
		errText = failures[0]
	}
	return Result{}, errors.New(errText)
}

// preferFirst 把 prefer 指名的后端挪到最前，其余保持原顺序；prefer 为空、或它本来就是第一个、
// 或槽里没有这个名字时原样返回（不另分配）。
func preferFirst(backends []toolconfig.Backend, prefer string) []toolconfig.Backend {
	if prefer == "" {
		return backends
	}
	index := -1
	for i, backend := range backends {
		if backend.Name == prefer {
			index = i
			break
		}
	}
	if index <= 0 {
		return backends
	}
	ordered := make([]toolconfig.Backend, 0, len(backends))
	ordered = append(ordered, backends[index])
	ordered = append(ordered, backends[:index]...)
	return append(ordered, backends[index+1:]...)
}

// timeoutOf 把槽的超时（毫秒，0 = 默认）换成时长。
func timeoutOf(ms int) time.Duration {
	if ms <= 0 {
		return defaultTimeout
	}
	return time.Duration(ms) * time.Millisecond
}

// capabilityName 是能力的界面名（配置里的标签；查不到就给键名）。
func capabilityName(key string) string {
	if label := toolconfig.CapabilityLabels[key]; label != "" {
		return label
	}
	return key
}

// toolFor 在可调工具里找后端指向的那个（来源 + 原始名）。
func toolFor(tools []Tool, backend toolconfig.Backend) (Tool, bool) {
	for _, tool := range tools {
		if tool.Server == backend.Source && tool.RawName == backend.Tool {
			return tool, true
		}
	}
	return Tool{}, false
}

// backendArgs 把规范入参映射成远端工具的入参：rename 换键名、extra 追加固定字段（与前端 composeBackendArgs 同口径）。
func backendArgs(backend toolconfig.Backend, input map[string]any) json.RawMessage {
	args := make(map[string]any, len(input)+len(backend.Extra))
	for key, value := range input {
		args[key] = value
	}
	for from, to := range backend.Rename {
		if value, ok := args[from]; ok {
			args[to] = value
			delete(args, from)
		}
	}
	for key, value := range backend.Extra {
		args[key] = value
	}
	raw, err := json.Marshal(args)
	if err != nil {
		// 入参里有函数 / 通道这类编不了的值：发一个空对象，让远端按「缺参数」报错，而不是在这边吞掉。
		return json.RawMessage("{}")
	}
	return raw
}

// readable 取工具返回里的可读部分：HTTP 工具桥的 tools/call 返回 JSON 文本（{ok, text, files, jobId}），
// 取 text 并列出产物文件与任务 id；普通 MCP 工具直接返回文本，原样给。非对象的 JSON 也原样给。
// 桥用 ok:false 报上游失败（错误在 error 里，不一定带 isError）：折成错误，不让调用方把这段 JSON 当结果。
func readable(text string) (string, error) {
	trimmed := strings.TrimSpace(text)
	var parsed struct {
		OK    *bool  `json:"ok"`
		Error string `json:"error"`
		Text  string `json:"text"`
		JobID string `json:"jobId"`
		Files []struct {
			Path string `json:"path"`
		} `json:"files"`
	}
	if err := json.Unmarshal([]byte(trimmed), &parsed); err != nil {
		return trimmed, nil
	}
	if parsed.OK != nil && !*parsed.OK {
		reason := strings.TrimSpace(parsed.Error)
		if reason == "" {
			reason = "外部工具返回失败（ok=false）"
		}
		return "", errors.New(reason)
	}
	if parsed.OK == nil && parsed.Text == "" && parsed.JobID == "" && parsed.Files == nil {
		return trimmed, nil
	}
	out := strings.TrimRight(parsed.Text, "\n")
	for _, file := range parsed.Files {
		out += "\n- " + file.Path
	}
	if parsed.JobID != "" {
		out += "\n任务 id：" + parsed.JobID
	}
	if strings.TrimSpace(out) == "" {
		return trimmed, nil
	}
	return out, nil
}

// waitTools 等槽里的后端出现在可调工具清单里。首次用某个来源时它才惰性启动，tools/list 要一点时间；
// 到点还没出现就把当时的清单交回去，让后面按「不可用」报错（那边的说法更具体）。
func (r *Runner) waitTools(ctx context.Context, backends []toolconfig.Backend) ([]Tool, error) {
	tools, err := r.deps.Tools()
	if err != nil {
		return nil, fmt.Errorf("读取 MCP 工具清单失败: %w", err)
	}
	deadline := r.deps.Now().Add(readyWait)
	for !anyReady(tools, backends) {
		if !r.deps.Now().Before(deadline) {
			break
		}
		r.logf("等待外部工具就绪")
		if !r.deps.Sleep(ctx, readyPoll) {
			break
		}
		if tools, err = r.deps.Tools(); err != nil {
			return nil, fmt.Errorf("读取 MCP 工具清单失败: %w", err)
		}
	}
	return tools, nil
}

// anyRemote 槽里有没有 MCP 后端（内置的不算）。
func anyRemote(backends []toolconfig.Backend) bool {
	for _, backend := range backends {
		if backend.Builtin == "" {
			return true
		}
	}
	return false
}

// anyReady 槽里有没有任何一个后端此刻可调（内置后端不算，它们不走这条链）。
func anyReady(tools []Tool, backends []toolconfig.Backend) bool {
	for _, backend := range backends {
		if backend.Builtin == "" {
			if _, found := toolFor(tools, backend); found {
				return true
			}
		}
	}
	return false
}
