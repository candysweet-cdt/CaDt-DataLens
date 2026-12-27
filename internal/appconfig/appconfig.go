// appconfig：应用配置文件（config.json，打开方式 / 插件目录 / 开发者模式 / 数据源）读写。
//
// Read 是「宽容读」：文件缺失、JSON 损坏、字段取值非法一律回落默认值，不向调用方抛错，
// 保证坏配置不会让应用起不来。设置变更一律通过 Update 读改写，避免不同窗口用旧快照覆盖彼此。
package appconfig

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"datalens/internal/appdata"
	"datalens/internal/atomfile"
)

// Config 是 config.json 的磁盘结构。
type Config struct {
	OpenMode             string   `json:"openMode"`
	SingleFileLaunchMode string   `json:"singleFileLaunchMode,omitempty"`
	AutoStart            bool     `json:"autoStart,omitempty"`
	CloseAction          string   `json:"closeAction,omitempty"`
	PluginsPathMode      string   `json:"pluginsPathMode,omitempty"`
	DisabledPlugins      []string `json:"disabledPlugins,omitempty"`
	DeveloperMode        bool     `json:"developerMode,omitempty"`
	DataSource           string   `json:"dataSource,omitempty"`
	// GitGuard 是「起进程前的 Git 守卫」的本机启用面（nil = 未启用）。三项语义、取值合法性
	// 与钳制都由 internal/gitguard 自己判定：本包只管磁盘形状，不解释守卫规则。
	//
	// 刻意不提供写通道（没有 SetGitGuard 绑定）：这道闸要拦的就是 AI 执行的命令，
	// 若开关也能被页面 JS / 插件 / 模型拨动，它就等于没有。启用只能由本机用户改这个文件。
	GitGuard *GitGuard `json:"gitGuard,omitempty"`
	// Capture 是屏幕截图设置（config.json 的 capture 段）。取值合法性归 internal/screencap：
	// 本包只管磁盘形状；nil = 还没有这一段，引擎按默认值处理。
	Capture *Capture `json:"capture,omitempty"`
	// GlobalHotkeys 是进程级全局快捷键设置（config.json 的 globalHotkeys 段）。
	// 取值合法性归 internal/hotkeys：本包只管磁盘形状；nil = 全用默认键且启用。
	GlobalHotkeys *GlobalHotkeys `json:"globalHotkeys,omitempty"`
}

// GlobalHotkeys 是 config.json 里 `globalHotkeys` 一项的原始形状。
// 键名与 internal/hotkeys.Settings 的语义对应，由该包的测试钉住：
//   - Enabled 为 nil = 未写，按开启处理；显式 false 才是关闭总开关；
//   - Bindings 里缺某个动作 = 用默认键；显式空串 = 用户清除了该动作的快捷键。
type GlobalHotkeys struct {
	Enabled  *bool             `json:"enabled,omitempty"`
	Bindings map[string]string `json:"bindings,omitempty"`
}

// Capture 是 config.json 里 `capture` 一项的原始形状。键名与 screencap.Settings 一一对应，
// 由 internal/screencap 的 parity 测试钉住。
type Capture struct {
	// Enabled 用指针区分「没写」与「写了 false」：没写 = 开启（默认值）。P0 没有设置页，这一段只能
	// 手写，「只想换个热键」而漏写 enabled 不能被读成关闭。
	Enabled    *bool  `json:"enabled,omitempty"`
	Hotkey     string `json:"hotkey,omitempty"`
	SaveDir    string `json:"saveDir,omitempty"`
	CopyOnSave bool   `json:"copyOnSave,omitempty"`
	// IncludeCursor：抓帧时把鼠标指针画进画面（做教程用）。缺省关。
	IncludeCursor bool `json:"includeCursor,omitempty"`
	// RememberSelection：下一轮截图自动框出上次的选区（反复截同一块时省事）。用指针区分
	// 「没写」与「写了 false」：没写 = 关（缺省值归 screencap.DefaultSettings；2026-12-27 起由开改关）。
	RememberSelection *bool `json:"rememberSelection,omitempty"`
	// OCRChoice：截图工具条的「文字识别」用外部工具 ocr 能力槽里的哪个后端（槽内的后端名）；
	// 留空 = 槽里的第一个。槽里配了哪几家归 tools.json 管，这里只记「选了哪一家」。
	OCRChoice string `json:"ocrChoice,omitempty"`
	// LastSelection：上一次截走的选区（哪块屏 + 该屏本地的物理像素矩形），只留最后一块，给
	// 「记住上次选区」恢复用。这是运行期记下的状态而不是用户偏好，跟着开关住在同一段里。
	LastSelection *CaptureSelection `json:"lastSelection,omitempty"`
}

// CaptureSelection 是 config.json 里 `capture.lastSelection` 一项的原始形状（物理像素，相对显示器原点）。
type CaptureSelection struct {
	Device string `json:"device,omitempty"`
	X      int    `json:"x"`
	Y      int    `json:"y"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
}

// GitGuard 是 config.json 里 `gitGuard` 一项的原始形状。
type GitGuard struct {
	// NodeExe 显式指定 node 可执行文件绝对路径；空 = 按 PATH 找 node。
	NodeExe string `json:"nodeExe,omitempty"`
	// Roots 是已启用的仓库根（绝对路径）；命令工作目录或会话根命中其一时才跑检查。
	Roots []string `json:"roots,omitempty"`
	// TimeoutMs 守卫子进程时间预算；越界由守卫钳制。
	TimeoutMs int `json:"timeoutMs,omitempty"`
}

// SingleFileLaunchFull is the default for both old installs and new profiles.
const (
	SingleFileLaunchFull  = "full"
	SingleFileLaunchLight = "light"
)

func NormalizeSingleFileLaunchMode(mode string) string {
	if mode == SingleFileLaunchLight {
		return SingleFileLaunchLight
	}
	return SingleFileLaunchFull
}

func SingleFileLaunchMode() string { return Read().SingleFileLaunchMode }

func SaveSingleFileLaunchMode(mode string) error {
	return Update(func(c *Config) { c.SingleFileLaunchMode = NormalizeSingleFileLaunchMode(mode) })
}

// 点窗口关闭按钮（X）时的行为。
const (
	// CloseActionAsk 每次点 X 都弹三选一确认框（取消 / 退出应用 / 最小化到托盘），是默认值。
	CloseActionAsk = "ask"
	// CloseActionExit 直接退出程序。
	CloseActionExit = "exit"
	// CloseActionTray 隐藏窗口留在托盘，进程与后台任务（AI 回合、终端、后台命令）继续跑。
	CloseActionTray = "tray"
)

// NormalizeCloseAction 归一化关闭行为取值，非法值回落「直接退出」
// （宁可退出也别把窗口藏起来让人找不着；ask 只在显式配置或首次默认时出现）。
func NormalizeCloseAction(action string) string {
	if action == CloseActionTray || action == CloseActionExit || action == CloseActionAsk {
		return action
	}
	return CloseActionExit
}

// 插件市场的数据源取值。词表归 plugins 域所有，但 config.json 的 schema 由本包负责——
// 「读配置」不该反过来 import「插件市场」。这里独立声明取值与归一规则，
// 两侧一致性由 internal/plugins 的 parity 测试守住（market_test.go）。
const (
	// MarketSourceGitee 默认数据源。
	MarketSourceGitee = "gitee"
	// MarketSourceGithub 镜像数据源。
	MarketSourceGithub = "github"
)

// NormalizeMarketSource 只认 gitee/github 两个值（大小写与空格不敏感），其余一律归一为默认的 gitee。
func NormalizeMarketSource(source string) string {
	if strings.EqualFold(strings.TrimSpace(source), MarketSourceGithub) {
		return MarketSourceGithub
	}
	return MarketSourceGitee
}

// Default 返回无配置时的默认值。
// 插件目录默认走全局应用数据目录（appdata），不落在 exe 旁——避免便携目录下
// 插件随程序复制/升级而丢失，也避免写入 Program Files 等只读位置。
func Default() Config {
	return Config{OpenMode: "tab", SingleFileLaunchMode: SingleFileLaunchFull, CloseAction: CloseActionAsk, PluginsPathMode: "appdata", DataSource: MarketSourceGitee}
}

// Path 返回 config.json 的绝对路径（应用数据根目录不可用时返回空串）。
func Path() string {
	root := appdata.Root()
	if root == "" {
		return ""
	}
	return filepath.Join(root, "config.json")
}

// Read 读取配置并归一化；文件缺失或损坏时返回默认值。
func Read() Config {
	cfg, _ := readConfig()
	return cfg
}

// 读配置允许回落默认值；更新时除了首次创建外，不能把暂时不可读或损坏的原文件覆盖掉。
func readConfig() (Config, error) {
	cfg := Default()
	path := Path()
	if path == "" {
		return cfg, fmt.Errorf("无法定位配置目录")
	}
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return cfg, nil
	}
	if err != nil {
		return cfg, err
	}
	var stored struct {
		Config
		SingleFileLaunchMode json.RawMessage `json:"singleFileLaunchMode"`
	}
	if err := json.Unmarshal(raw, &stored); err != nil {
		return cfg, err
	}
	// openMode 只支持 tab：「一个文件一个窗口」在 v3 一进程多窗口下会造成同工作区
	// 双开（会话/监听/租约按单打开语义设计），用户裁定禁用。
	// 旧配置里的 window 值一律回落 tab。
	cfg.CloseAction = NormalizeCloseAction(stored.CloseAction)
	// A malformed value only resets this setting, not the entire config.
	var mode string
	_ = json.Unmarshal(stored.SingleFileLaunchMode, &mode)
	cfg.SingleFileLaunchMode = NormalizeSingleFileLaunchMode(mode)
	// 两种合法模式都认，尊重老用户显式保存的 portable（exe 旁）；其余取值回落默认 appdata。
	if stored.PluginsPathMode == "appdata" || stored.PluginsPathMode == "portable" {
		cfg.PluginsPathMode = stored.PluginsPathMode
	}
	if stored.DisabledPlugins != nil {
		cfg.DisabledPlugins = stored.DisabledPlugins
	}
	cfg.AutoStart = stored.AutoStart
	cfg.DeveloperMode = stored.DeveloperMode
	cfg.DataSource = NormalizeMarketSource(stored.DataSource)
	// 守卫配置原样透传（语义归 internal/gitguard 判）。不透传的话，设置页任何一次
	// 「整份读回再写回」都会把用户手写的 gitGuard 静默抹掉。
	cfg.GitGuard = stored.GitGuard
	// 截图设置原样透传（取值合法性归 internal/screencap 判）；设置页任何一次「读回再写回」
	// 都不能把用户手写的 capture 段静默抹掉。
	cfg.Capture = stored.Capture
	// 全局快捷键设置同样原样透传（语义归 internal/hotkeys 判）。
	cfg.GlobalHotkeys = stored.GlobalHotkeys
	return cfg, nil
}

var writeMu sync.Mutex

// Update 串行化进程内 config.json 所有字段的读改写。change 只修改当前快照，不执行 I/O 或重入。
func Update(change func(*Config)) error {
	writeMu.Lock()
	defer writeMu.Unlock()
	cfg, err := readConfig()
	if err != nil {
		return err
	}
	change(&cfg)
	return saveLocked(cfg)
}

// Save 显式替换整份配置；持有旧快照的调用方须改用 Update。
func Save(cfg Config) error {
	writeMu.Lock()
	defer writeMu.Unlock()
	return saveLocked(cfg)
}

func saveLocked(cfg Config) error {
	path := Path()
	if path == "" {
		return fmt.Errorf("无法定位配置目录")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		return err
	}
	cfg.SingleFileLaunchMode = NormalizeSingleFileLaunchMode(cfg.SingleFileLaunchMode)
	raw, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	// 原子写：os.WriteFile 先截断再写，写一半崩溃/断电会留下半截 JSON，
	// Read 解析失败后直接回落 Default()，用户设置被静默重置。
	return atomfile.WriteFileAtomicMode(path, raw, 0o644)
}

// OpenMode 返回文件打开方式（仅 tab；window 已禁用，见 Read）。
func OpenMode() string {
	return Read().OpenMode
}

// AutoStart and SaveAutoStart store only the user's explicit choice.
func AutoStart() bool             { return Read().AutoStart }
func SaveAutoStart(on bool) error { return Update(func(c *Config) { c.AutoStart = on }) }

// CloseAction 返回点窗口关闭按钮时的行为（exit / tray）。
func CloseAction() string {
	return Read().CloseAction
}

// SaveCloseAction 只改关闭行为，其余字段按当前磁盘值原样带过去再整份写回。
func SaveCloseAction(action string) error {
	return Update(func(c *Config) { c.CloseAction = NormalizeCloseAction(action) })
}
