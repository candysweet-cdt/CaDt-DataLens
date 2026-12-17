// mcp_samples.go：内置 MCP 示例——脚本随 exe 内嵌，按需释放到应用数据目录并合并进 mcp.json。
// 只内置脚本，不内置 Python / whisper 模型 / OCR 引擎（体积红线）；运行时由系统或用户提供。
package mcpsamples

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"datalens/internal/appdata"
	"datalens/internal/atomfile"
	"datalens/internal/mcp"
	"datalens/internal/toolconfig"
)

// samplesWriteMu 串行化对 tools.json 的读-改-写（与 toolsettings 的 toolsWriteMu 分属两包，
// 但都只在 UI 触发的短写路径里用；这里至少防同一进程内两次安装并发覆盖）。
var samplesWriteMu sync.Mutex

// Samples 内置 MCP 示例的列出与安装。
// Deps 是宿主注入的引擎依赖。
type Deps struct {
	// Logf 诊断日志（根壳注入 writeAppLog）。
	Logf func(level, format string, args ...any)
	// Version 应用版本，用于释放目录隔离（升级后落新目录，旧目录随存储清理回收）。
	Version string
}

type Samples struct {
	deps Deps
}

// NewSamples 构造绑定承载类型。
func NewSamples(deps Deps) *Samples { return &Samples{deps: deps} }

var (
	// Embedded 随 exe 分发的 docs/mcp-samples 资源（main/mcp_samples.go 注入）。
	Embedded fs.FS
)

type mcpSampleDef struct {
	ID            string
	Name          string
	Description   string
	Capability    string
	File          string
	Command       string
	PrepArgs      []string
	ToolName      string
	EnvKeys       []string
	Prerequisites []string
}

var mcpSampleDefs = []mcpSampleDef{
	// tts_sapi 的 Command 必须是 Win10/11 自带的 Windows PowerShell 5.1（powershell.exe），
	// 不能写 pwsh：pwsh 是需另装的 PowerShell 7，干净系统上 exec 找不到它，server 直接
	// state=failed、toolCount=0（实测：装完即失败，改成 powershell 立刻 connected）。
	// 脚本本身只用 System.Speech，5.1 下完全可用；与 ocr_windows 示例保持同一约定。
	{
		ID: "tts_sapi", Name: "Windows 语音合成（SAPI）",
		Description: "用系统 SAPI 把文本合成 WAV 文件，离线、零安装。",
		Capability:  "tts", File: "tts-sapi.ps1", Command: "powershell",
		PrepArgs: []string{"-NoProfile", "-ExecutionPolicy", "Bypass", "-File"}, ToolName: "tts_sapi",
		Prerequisites: []string{"Windows PowerShell 5.1（Win10/11 自带，无需另装 PowerShell 7）", "无需联网"},
	},
	{
		ID: "ocr_windows", Name: "Windows OCR（系统引擎）",
		Description: "用 Windows.Media.Ocr 识别图片中的文字；PDF 需先转成图片。",
		Capability:  "ocr", File: "ocr-windows.ps1", Command: "powershell",
		PrepArgs: []string{"-NoProfile", "-ExecutionPolicy", "Bypass", "-File"}, ToolName: "ocr_windows",
		Prerequisites: []string{"Windows PowerShell 5.1（WinRT 投影）", "对应语言的 OCR 语言包（中文需安装）"},
	},
	{
		ID: "asr_whisper", Name: "whisper.cpp 语音识别",
		Description: "用本机 whisper.cpp 把音频转成文字。",
		Capability:  "asr", File: "asr-whisper.py", Command: "python",
		PrepArgs: []string{"-u"}, ToolName: "asr_whisper",
		EnvKeys:       []string{"WHISPER_CLI", "WHISPER_MODEL"},
		Prerequisites: []string{"Python 3.9+", "whisper.cpp（whisper-cli.exe）", "ggml 模型（自备，不随应用分发）"},
	},
}

// MCPSampleInfo 给设置页与 AI 的示例元数据；Installed 只看 mcp.json 是否有同名服务器。
type MCPSampleInfo struct {
	ID             string   `json:"id"`
	Name           string   `json:"name"`
	Description    string   `json:"description"`
	Capability     string   `json:"capability"`
	ServerName     string   `json:"serverName"`
	ToolName       string   `json:"toolName"`
	PublicToolName string   `json:"publicToolName"`
	Prerequisites  []string `json:"prerequisites"`
	EnvKeys        []string `json:"envKeys"`
	Installed      bool     `json:"installed"`
	ScriptPath     string   `json:"scriptPath"`
	ScriptExists   bool     `json:"scriptExists"`
	CommandPreview string   `json:"commandPreview"`
	ClientEnabled  bool     `json:"clientEnabled"`
}

func mcpSampleByID(id string) (mcpSampleDef, bool) {
	key := strings.TrimSpace(id)
	for _, def := range mcpSampleDefs {
		if def.ID == key {
			return def, true
		}
	}
	return mcpSampleDef{}, false
}

// mcpSamplesRoot 示例释放根：与应用数据目录一致（mcp.json 就放在那里）。
// 不再问 mcp 要路径——那要求 mcp 持有一个应用数据目录的全局钩子。
func mcpSamplesRoot() string { return appdata.Root() }

func mcpSamplesDir(version string) string {
	root := mcpSamplesRoot()
	if root == "" {
		return ""
	}
	return filepath.Join(root, "builtin-mcp-samples", version)
}

func mcpSampleScriptPath(def mcpSampleDef, version string) string {
	dir := mcpSamplesDir(version)
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, def.File)
}

func mcpSamplePublicToolName(def mcpSampleDef) string {
	return "mcp__" + def.ServerName() + "__" + def.ToolName
}

// ServerName 示例的服务器名与 ID 一致（都是合法 MCP 名）。
func (d mcpSampleDef) ServerName() string { return d.ID }

// ServerNames 返回内置示例注册的服务器名（= 示例 id），供配置诊断列出「同名会被用户配置盖掉」
// 的那批名字——不需要构造一次 Samples 实例，也不碰 appdata。
func ServerNames() []string {
	out := make([]string, 0, len(mcpSampleDefs))
	for _, def := range mcpSampleDefs {
		out = append(out, def.ServerName())
	}
	sort.Strings(out)
	return out
}

func mcpSampleCommandPreview(def mcpSampleDef, scriptPath string) string {
	parts := []string{def.Command}
	parts = append(parts, def.PrepArgs...)
	parts = append(parts, scriptPath)
	for i, part := range parts {
		if strings.ContainsAny(part, " \t") {
			parts[i] = `"` + part + `"`
		}
	}
	return strings.Join(parts, " ")
}

// mcpSampleSource 把示例写成 tools.json 的工具来源（v3 唯一配置源）。
// 以前写的是 mcp.json——v3 起运行态与设置页都只读 tools.json，写旧文件的结果是
// 页面显示「已安装」但服务器列表里没有、进程也起不来。
func mcpSampleSource(def mcpSampleDef, scriptPath string) toolconfig.Source {
	args := append([]string{}, def.PrepArgs...)
	args = append(args, scriptPath)
	source := toolconfig.Source{
		Transport:    toolconfig.TransportStdio,
		Command:      def.Command,
		Args:         args,
		EnabledTools: []string{def.ToolName},
		Notes:        "内置示例：" + def.Name,
	}
	if len(def.EnvKeys) > 0 {
		source.Env = make(map[string]string, len(def.EnvKeys))
		for _, key := range def.EnvKeys {
			source.Env[key] = ""
		}
	}
	return source
}

// samplesConfigPath 返回 tools.json 路径（内置示例的配置只落这里）。
func samplesConfigPath() (string, error) {
	root := mcpSamplesRoot()
	if root == "" {
		return "", appdata.ErrNoRoot
	}
	return filepath.Join(root, "tools.json"), nil
}

func readSamplesConfig() (toolconfig.Config, error) {
	path, err := samplesConfigPath()
	if err != nil {
		return toolconfig.Config{}, err
	}
	return toolconfig.Read(path)
}

func writeSamplesConfig(cfg toolconfig.Config) error {
	path, err := samplesConfigPath()
	if err != nil {
		return err
	}
	return toolconfig.Write(path, cfg)
}

func materializeMCPSample(def mcpSampleDef, version string) (string, error) {
	path := mcpSampleScriptPath(def, version)
	if path == "" {
		return "", appdata.ErrNoRoot
	}
	return writeSampleScript(def, path)
}

// writeSampleScript 把内嵌脚本写到指定路径（内容一致则跳过）。调用方负责路径合法性。
func writeSampleScript(def mcpSampleDef, path string) (string, error) {
	raw, err := fs.ReadFile(Embedded, "docs/mcp-samples/"+def.File)
	if err != nil {
		return "", fmt.Errorf("内置示例缺失：%w", err)
	}
	if existing, err := os.ReadFile(path); err == nil && bytes.Equal(existing, raw) {
		return path, nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return "", err
	}
	if err := atomfile.WriteFileAtomicMode(path, raw, 0o644); err != nil {
		return "", err
	}
	return path, nil
}

// sampleScriptInConfig 找出 cfg 参数里指向「我们自己释放的示例脚本」的路径。
// 只认 <应用数据>/builtin-mcp-samples/ 下的同名文件：用户在别处自备一份同名脚本时
// （README 也支持单独分发），绝不去覆盖它。
func sampleScriptInConfig(def mcpSampleDef, cfg mcp.MCPServerConfig) string {
	return sampleScriptInArgs(def, cfg.Args)
}

func sampleScriptInArgs(def mcpSampleDef, args []string) string {
	root := mcpSamplesRoot()
	if root == "" {
		return ""
	}
	base := filepath.Join(root, "builtin-mcp-samples")
	for _, arg := range args {
		raw := strings.TrimSpace(arg)
		if raw == "" || !strings.EqualFold(filepath.Base(raw), def.File) {
			continue
		}
		abs, err := filepath.Abs(raw)
		if err != nil {
			continue
		}
		if !strings.HasPrefix(strings.ToLower(abs), strings.ToLower(base)+string(os.PathSeparator)) {
			continue
		}
		return abs
	}
	return ""
}

// EnsureServerScript 是 mcp.PrepareServer 的实现：服务器每次 spawn 前的自愈。
// 触发场景都是真实的：设置 → 存储清理把 builtin-mcp-samples 当缓存删掉（脚本没了、
// mcp.json 里的绝对路径还在），或版本升级后释放目录变成新版本号而配置仍指旧路径。
// 两种情况下没有这条路径，已注册的服务器会初始化失败十次后放弃，日志被启动横幅刷屏。
func EnsureServerScript(cfg mcp.MCPServerConfig, deps Deps) {
	for _, def := range mcpSampleDefs {
		path := sampleScriptInConfig(def, cfg)
		if path == "" {
			continue
		}
		if _, err := os.Stat(path); err == nil {
			continue
		}
		if _, err := writeSampleScript(def, path); err != nil {
			deps.logf("warn", "内置 MCP 示例脚本补回失败（%s）：%v", path, err)
			return
		}
		deps.logf("info", "内置 MCP 示例脚本已补回：%s", path)
	}
}

func (d Deps) logf(level, format string, args ...any) {
	if d.Logf != nil {
		d.Logf(level, format, args...)
	}
}

// MCPSamplesList 列出内置示例；只读，不释放脚本。Installed 看 tools.json 是否有同名来源。
func (s *Samples) MCPSamplesList() ([]MCPSampleInfo, error) {
	cfg, err := readSamplesConfig()
	if err != nil {
		return nil, err
	}
	out := make([]MCPSampleInfo, 0, len(mcpSampleDefs))
	for _, def := range mcpSampleDefs {
		path := mcpSampleScriptPath(def, s.deps.Version)
		_, statErr := os.Stat(path)
		_, installed := cfg.Sources[def.ServerName()]
		out = append(out, MCPSampleInfo{
			ID: def.ID, Name: def.Name, Description: def.Description, Capability: def.Capability,
			ServerName: def.ServerName(), ToolName: def.ToolName, PublicToolName: mcpSamplePublicToolName(def),
			Prerequisites: def.Prerequisites, EnvKeys: def.EnvKeys,
			Installed: installed, ScriptPath: path, ScriptExists: statErr == nil,
			CommandPreview: mcpSampleCommandPreview(def, path),
			ClientEnabled:  toolconfig.EnabledState(cfg),
		})
	}
	return out, nil
}

// MCPInstallSample 释放示例脚本并写进 tools.json 的工具来源（v3 唯一配置源；同名来源已存在时
// 拒绝，不覆盖用户配置）。会释放脚本并在本机注册服务器；调用方（设置页 / AI 审批卡）
// 必须先向用户确认命令。
func (s *Samples) MCPInstallSample(id string) (map[string]interface{}, error) {
	def, ok := mcpSampleByID(id)
	if !ok {
		return nil, errors.New("未知内置示例：" + id)
	}
	samplesWriteMu.Lock()
	defer samplesWriteMu.Unlock()
	cfg, err := readSamplesConfig()
	if err != nil {
		return nil, err
	}
	if cfg.Sources == nil {
		cfg.Sources = map[string]toolconfig.Source{}
	}
	if src, exists := cfg.Sources[def.ServerName()]; exists {
		// 已注册但脚本被清掉了（存储清理 / 版本升级）：只补回脚本，不动用户改过的
		// EnabledTools / Env——否则这里一律报「已存在同名来源」，用户没有出路，
		// 只能先删条目再重装，等于配置永久失效。
		if missing := sampleScriptInArgs(def, src.Args); missing != "" {
			if _, statErr := os.Stat(missing); statErr != nil {
				if _, err := writeSampleScript(def, missing); err != nil {
					return nil, err
				}
				note := "已存在同名服务器，但脚本缺失：已按原路径补回脚本，服务器配置未改动。"
				if !toolconfig.EnabledState(cfg) {
					note += " MCP 客户端总开关当前是关闭的，需要用户开启。"
				}
				return map[string]interface{}{
					"installed":      true,
					"repaired":       true,
					"id":             def.ID,
					"name":           def.Name,
					"serverName":     def.ServerName(),
					"toolName":       def.ToolName,
					"publicToolName": mcpSamplePublicToolName(def),
					"scriptPath":     missing,
					"commandPreview": mcpSampleCommandPreview(def, missing),
					"envKeys":        def.EnvKeys,
					"note":           note,
				}, nil
			}
		}
		return nil, fmt.Errorf("已存在同名 MCP 服务器 %q；请先在设置里删除或改名后再安装示例", def.ServerName())
	}
	path, err := materializeMCPSample(def, s.deps.Version)
	if err != nil {
		return nil, err
	}
	cfg.Sources[def.ServerName()] = mcpSampleSource(def, path)
	if cfg.Version == 0 {
		cfg.Version = toolconfig.Version
	}
	if err := writeSamplesConfig(cfg); err != nil {
		return nil, err
	}
	note := "示例已释放并写入工具来源（tools.json）。"
	if len(def.EnvKeys) > 0 {
		note += "请让用户在 设置 → AI → 外部工具 → MCP 服务器 → 编辑 里填写环境变量值（" + strings.Join(def.EnvKeys, "、") + "）。"
	}
	note += "需要把它作为外部能力来源时，在「能力来源」把对应能力绑定到 " + mcpSamplePublicToolName(def) + "。"
	if !toolconfig.EnabledState(cfg) {
		note += " MCP 客户端总开关当前是关闭的，需要用户开启。"
	}
	return map[string]interface{}{
		"installed":      true,
		"id":             def.ID,
		"name":           def.Name,
		"serverName":     def.ServerName(),
		"toolName":       def.ToolName,
		"publicToolName": mcpSamplePublicToolName(def),
		"scriptPath":     path,
		"commandPreview": mcpSampleCommandPreview(def, path),
		"envKeys":        def.EnvKeys,
		"note":           note,
	}, nil
}
