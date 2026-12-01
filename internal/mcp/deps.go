package mcp

// deps.go：宿主注入（2026-12-01 deps 契约）。
//
// 此前是五个包级变量——AppDataDir / Logf / Version / ImageSaver / PrepareServer，
// 由根壳 init 逐个赋值，init 的字典序因此成了事实上的依赖顺序
// （embed_assets.go 早于 host.go，所以要写「转发闭包而不是取函数值」）。
// 现在随 Client 构造一次注入，Manager 与每条连接共用同一份。

// Deps 是宿主注入的引擎依赖。五项都可为空，空即对应降级行为：
//   - ConfigDir 空：没有 mcp.json 可用，配置读写返回 appdata.ErrNoRoot；
//   - Logf 空：日志静默；
//   - Version 空：握手时 clientInfo.version 为空串；
//   - ImageSaver 空：用内置 DefaultImageSaver（%TEMP%/CaDt-DataLens/mcp-images）；
//   - PrepareServer 空：不做 spawn 前自愈。
type Deps struct {
	ConfigDir     func() string
	Logf          func(level, format string, args ...any)
	Version       string
	ImageSaver    func(mime string, data []byte) (string, error)
	PrepareServer func(cfg MCPServerConfig)
}

func (d Deps) logf(level, format string, args ...any) {
	if d.Logf != nil {
		d.Logf(level, format, args...)
	}
}

// configPath 返回 mcp.json 路径；目录不可用时为空串（读写侧统一转成 appdata.ErrNoRoot）。
func (d Deps) configPath() string {
	if d.ConfigDir == nil {
		return ""
	}
	return ConfigFilePathAt(d.ConfigDir())
}

func (d Deps) readConfig() (MCPConfig, error) { return readMCPConfigAt(d.configPath()) }

func (d Deps) writeConfig(cfg MCPConfig) error { return writeMCPConfigAt(d.configPath(), cfg) }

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
