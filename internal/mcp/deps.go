package mcp

import "encoding/json"

// deps.go：宿主注入。
//
// 此前是五个包级变量——AppDataDir / Logf / Version / ImageSaver / PrepareServer，
// 由根壳 init 逐个赋值，init 的字典序因此成了事实上的依赖顺序
// （embed_assets.go 早于 host.go，所以要写「转发闭包而不是取函数值」）。
// 现在随 Client 构造一次注入，Manager 与每条连接共用同一份。

// Deps 是宿主注入的引擎依赖。六项都可为空，空即对应降级行为：
//   - ConfigDir 空：没有 mcp.json 可用，配置读写返回 appdata.ErrNoRoot；
//   - Logf 空：日志静默；
//   - Version 空：握手时 clientInfo.version 为空串；
//   - ImageSaver 空：用内置 DefaultImageSaver（%TEMP%/CaDt-DataLens/mcp-images）；
//   - PrepareServer 空：不做 spawn 前自愈。
//   - ImageToModel 空：结果里的图只在文本里给路径，不产生 CallResult.Image；
type Deps struct {
	DesktopSchema func() ([]byte, error)
	// DesktopOverlay 由宿主持有，跨 Worker 空闲回收。返回关闭方法与事件入口。
	// MCPConfig.DesktopOverlay 为 false 时不会调用它：宿主改挂空反馈层占位。
	DesktopOverlay func() (closeOverlay func(), handle func(string, int32, int32), err error)
	// DesktopHotkey 为一次控制会话安装宿主级急停热键监听（Ctrl+Alt+F10），覆盖整个
	// 控制会话（思考、观察、Worker 空闲回收期间都生效）。返回停止函数；nil = 不安装
	// （测试注入 / 非桌面平台）。root 接 StartDesktopHotkey。
	DesktopHotkey func(onStop func()) (stop func(), err error)
	ConfigDir     func() string
	Logf          func(level, format string, args ...any)
	Version       string
	ImageSaver    func(mime string, data []byte) (string, error)
	PrepareServer func(cfg MCPServerConfig)
	// ReadSources 覆盖默认的 mcp.json 读取：v2（tools.json）由宿主翻译成 MCPConfig 后注入。
	// 给了它，本包就不再直接读 mcp.json——P1 之后运行态的唯一来源是 v2。
	ReadSources func() (MCPConfig, error)
	// WriteSources 覆盖默认的 mcp.json 写入（同上，写回 v2）。
	WriteSources func(cfg MCPConfig) error
	// ImageToModel 判定一次调用的结果图能否直接给模型看（截图直达模型）。给的是这一行的配置、
	// 原始工具名与原始参数：哪些 server、哪些工具、带不带 save_path 由宿主决定——本包不认识
	// 桌面组件（它 import 本包），不能反过来按 server 名写死。
	ImageToModel func(cfg MCPServerConfig, rawName string, args json.RawMessage) bool
	// ResolveToken 解析远程来源的凭据引用（dpapi:<id> → 明文令牌），供 Bearer 鉴权使用。
	// 空 = 不支持解密（该平台无 dpapi）或未配置；HTTP 传输据此不发 Authorization。
	ResolveToken func(tokenRef string) string
}

func (d Deps) logf(level, format string, args ...any) {
	if d.Logf != nil {
		d.Logf(level, format, args...)
	}
}

// imageToModel 是 ImageToModel 的空值安全形态。
func (d Deps) imageToModel(cfg MCPServerConfig, rawName string, args json.RawMessage) bool {
	return d.ImageToModel != nil && d.ImageToModel(cfg, rawName, args)
}

// configPath 返回 mcp.json 路径；目录不可用时为空串（读写侧统一转成 appdata.ErrNoRoot）。
func (d Deps) configPath() string {
	if d.ConfigDir == nil {
		return ""
	}
	return ConfigFilePathAt(d.ConfigDir())
}

func (d Deps) readConfig() (MCPConfig, error) {
	if d.ReadSources != nil {
		return d.ReadSources()
	}
	return readMCPConfigAt(d.configPath())
}

func (d Deps) writeConfig(cfg MCPConfig) error {
	if d.WriteSources != nil {
		return d.WriteSources(cfg)
	}
	return writeMCPConfigAt(d.configPath(), cfg)
}

func (d Deps) imageSaver() func(string, []byte) (string, error) {
	if d.ImageSaver != nil {
		return d.ImageSaver
	}
	return DefaultImageSaver
}

func (d Deps) prepareServer(cfg MCPServerConfig) {
	if d.PrepareServer != nil {
		d.PrepareServer(cfg)
	}
}

// resolveToken 是 ResolveToken 的空值安全形态（空 = 无令牌，HTTP 传输不发 Authorization）。
func (d Deps) resolveToken(tokenRef string) string {
	if d.ResolveToken == nil {
		return ""
	}
	return d.ResolveToken(tokenRef)
}
