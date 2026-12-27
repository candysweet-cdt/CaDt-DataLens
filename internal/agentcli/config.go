package agentcli

// config.go 收集 --show-config 所需的配置事实。各域的路径和读取能力由宿主注入，
// internal/configdiag 负责报告形状和覆盖计算。
//
// 两条硬口径（与信封同源）：
//   - **值一律不输出**：只列键名、条目名与数量；AI 配置整文件 DPAPI 加密，env 只报名字。
//   - **一条配置坏了不影响其余来源照算**：坏来源只在自己那一行标 ParseError，且不认领键。

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"datalens/internal/configdiag"
)

const (
	// skillsBuiltinSource 是内嵌技能在 embed FS 里的目录名（与 embed_assets 同源）。
	skillsBuiltinSource = "docs/skills"
	// memoryIndexName 是记忆索引文件名（前端注入读的就是它）。
	memoryIndexName = "MEMORY.md"
)

// ConfigSources 提供配置落点与各域已有的读取能力。
type ConfigSources struct {
	AppPath          func() string
	AppDefaults      func() any
	ReadGitGuard     func() *ConfigGitGuard
	GitGuardPath     func(root string) string
	GitGuardScript   func() ([]byte, error)
	AIPath           func() string
	ReadAI           func() (string, error)
	ModelCatalogPath func(root string) string
	// ModelCatalogV2Path 模型目录 v2 单槽缓存路径（可选；nil = 本报告不列该来源）。
	ModelCatalogV2Path func(root string) string
	MCPServerNames     func(root string) ([]string, error)
	MCPSampleNames     func() []string
	ProjectRulesPath   func(workspace string) (string, error)
	EnvironmentPath    func() string
	ReadEnvironment    func() (*ConfigEnvironment, error)
	RepoRoot           func(workspace string) string
	EmbeddedSkills     fs.FS
	// DataContainer 解析工作区数据容器（追加 .cadt 即工作区数据根）。
	// A 类落点（工作区私有数据）按它投影；nil = 保持项目内 .cadt。
	DataContainer func(workspace string) (string, error)
}

// ConfigGitGuard 是配置诊断需要的 Git 守卫配置字段。
type ConfigGitGuard struct {
	Roots   []string
	NodeExe string
}

// ConfigEnvironment 只携带诊断可输出的环境变量元数据。
type ConfigEnvironment struct {
	EnabledNames []string
	Encrypted    bool
}

func (src ConfigSources) validate() {
	if src.AppPath == nil || src.AppDefaults == nil || src.ReadGitGuard == nil ||
		src.GitGuardPath == nil || src.GitGuardScript == nil || src.AIPath == nil || src.ReadAI == nil ||
		src.ModelCatalogPath == nil || src.MCPServerNames == nil || src.MCPSampleNames == nil ||
		src.ProjectRulesPath == nil || src.EnvironmentPath == nil || src.ReadEnvironment == nil || src.RepoRoot == nil {
		panic("agentcli.NewService：配置诊断的读取能力未注入完整")
	}
}

type configOptions struct {
	// AppDataRoot 是应用数据根（config.json / ai-config.json / mcp.json / guards 都在它下面）。
	AppDataRoot string
	// Workspace 是本次 --cwd 解析后的工作区（项目规则、工作区技能、记忆落点都按它算）。
	Workspace  string
	AppVersion string
	// Now 便于测试注入；零值取 time.Now。
	Now func() time.Time
}

// collectConfig 收集全部来源。任何单个来源探测失败都只是它自己的一行状态。
func collectConfig(src ConfigSources, opts configOptions) configdiag.Report {
	now := opts.Now
	if now == nil {
		now = time.Now
	}
	root := opts.AppDataRoot
	cwd := opts.Workspace
	sources := src.appConfigSources()
	sources = append(sources, src.gitGuardSource(root), src.aiConfigSource())
	sources = append(sources, src.catalogSource(root)...)
	sources = append(sources, src.mcpSources(root)...)
	sources = append(sources, src.projectRulesSource(cwd), src.envVarsSource())
	// A 类：工作区私有数据（技能 / 记忆索引）按宿主解析的数据容器投影；
	// 解析不出来时退回项目内 .cadt，并在报告里说明原因（诊断是只读的，不写盘）。
	container, containerErr := src.containerFor(cwd)
	sources = append(sources, src.skillSources(root, cwd, container)...)
	report := configdiag.Build(configdiag.Input{
		RepoRoot:    src.RepoRoot(cwd),
		AppVersion:  opts.AppVersion,
		Workspace:   cwd,
		GeneratedAt: now().Format("2006-01-02 15:04:05"),
		Sources:     sources,
		MemoryFiles: memoryFiles(cwd, root, container),
	})
	if containerErr != nil {
		report.Warnings = append(report.Warnings, "工作区数据目录不可用（"+containerErr.Error()+"）：技能与记忆索引按项目内 .cadt 投影")
	}
	return report
}

// containerFor 解析工作区数据容器；宿主未注入或解析失败时返回空串（= 项目内 .cadt）。
func (src ConfigSources) containerFor(workspace string) (string, error) {
	if src.DataContainer == nil {
		return "", nil
	}
	container, err := src.DataContainer(workspace)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(container), nil
}

// dataRootOf 返回工作区数据根目录（A 类落点）。
// 容器为空、或与项目根同址（项目内模式）时返回 <cwd>/.cadt——路径逐字不变；
// 外置模式返回 <容器>/.cadt，主目录里不再产生 .cadt。
func dataRootOf(cwd, container string) string {
	c := strings.TrimSpace(container)
	if c == "" || samePath(c, cwd) {
		return filepath.Join(cwd, ".cadt")
	}
	return filepath.Join(c, ".cadt")
}

// samePath 词法比较两条路径是否同址（Windows 大小写不敏感）。
func samePath(a, b string) bool {
	return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
}

// appConfigSources 给出 config.json 与内置默认值两条（同命名空间，磁盘赢默认）。
func (src ConfigSources) appConfigSources() []configdiag.Source {
	disk := probeJSONSource("app_config", "应用配置（设置页落盘）", src.AppPath(), "app_config")
	disk.Rank(10)
	defaults := configdiag.Source{
		ID: "app_defaults", Label: "内置默认值（磁盘没写的键取自这里）", Path: "(编译内置)",
		Namespace: "app_config", Exists: true, Readable: true, Contributes: jsonTopKeys(src.AppDefaults()),
	}
	defaults.Rank(90)
	return []configdiag.Source{disk, defaults}
}

func (src ConfigSources) gitGuardSource(root string) configdiag.Source {
	cfg := src.ReadGitGuard()
	path := src.GitGuardPath(root)
	out := configdiag.Source{
		ID: "git_guard", Label: "AI 起进程前的 Git 守卫（P1）", Path: path, Namespace: "git-guard",
		Exists: path != "", Readable: true,
	}
	out.Rank(15)
	if cfg == nil {
		out.Contributes = []string{}
		out.Notes = "未启用：config.json 没有 gitGuard 一项。启用=在该文件写 \"gitGuard\": {\"roots\": [\"D:\\repo\"]}，应用不提供写入口（模型不该能关掉拦自己的闸）"
		return out
	}
	out.Contributes = []string{"gitGuard.roots", "gitGuard.nodeExe", "gitGuard.timeoutMs"}
	names := make([]string, 0, len(cfg.Roots))
	for _, r := range cfg.Roots {
		names = append(names, filepath.Base(strings.TrimRight(r, `\/`)))
	}
	parts := []string{"已登记根 " + fmtCount(len(cfg.Roots), names)}
	if strings.TrimSpace(cfg.NodeExe) != "" {
		if _, err := os.Stat(cfg.NodeExe); err != nil {
			parts = append(parts, "配置的 node 不存在："+cfg.NodeExe)
		} else {
			parts = append(parts, "node 由配置指定")
		}
	} else {
		parts = append(parts, "node 走 PATH 查找")
	}
	want, err := src.GitGuardScript()
	switch {
	case err != nil:
		parts = append(parts, "内嵌脚本不可用："+err.Error())
	case path == "":
		parts = append(parts, "应用数据目录不可用，脚本无法释放")
	default:
		have, rErr := os.ReadFile(path)
		switch {
		case rErr != nil:
			parts = append(parts, "脚本尚未释放（首次检查时自动写出）")
		case string(have) != string(want):
			parts = append(parts, "已释放的脚本与内嵌副本不一致，下次检查会自愈重写")
		default:
			parts = append(parts, fmt.Sprintf("脚本与内嵌副本一致（%d 字节）", len(have)))
		}
	}
	out.Notes = strings.Join(parts, " · ")
	return out
}

func (src ConfigSources) aiConfigSource() configdiag.Source {
	path := src.AIPath()
	out := configdiag.Source{
		ID: "ai_config", Label: "AI 模型与账号配置", Path: path, Namespace: "model",
		Exists: path != "", Readable: true, Encrypted: true,
	}
	out.Rank(20)
	plain, err := src.ReadAI()
	if err != nil {
		out.ParseError = err.Error()
		return out
	}
	if strings.TrimSpace(plain) == "" {
		out.Exists = false
		out.Notes = "还没有写过 AI 配置（设置 → AI 助手）"
		return out
	}
	var parsed map[string]any
	if uErr := json.Unmarshal([]byte(plain), &parsed); uErr != nil {
		out.ParseError = "解密后不是合法 JSON：" + uErr.Error()
		return out
	}
	out.Contributes = mapKeys(parsed)
	out.Bytes = int64(len(plain))
	out.Notes = "整文件 DPAPI 加密；报告只列键名，不列任何凭据"
	return out
}

func (src ConfigSources) catalogSource(root string) []configdiag.Source {
	model := probeJSONSource("model_catalog", "远程模型表缓存（设置 → AI → 模型表）", src.ModelCatalogPath(root), "model-catalog")
	model.Rank(30)
	out := []configdiag.Source{model}
	if src.ModelCatalogV2Path != nil {
		v2 := probeCatalogV2Source(src.ModelCatalogV2Path(root))
		v2.Rank(31)
		out = append(out, v2)
	}
	return out
}

// probeCatalogV2Source 只报 v2 单槽缓存的可用性与版本（revision / 缓存时间），
// 不打印目录原文、来源键或原 URL。
func probeCatalogV2Source(path string) configdiag.Source {
	src := configdiag.Source{
		ID: "model_catalog_v2", Label: "模型目录 v2 缓存（设置 → AI → 模型表）",
		Path: path, Namespace: "model-catalog", Exists: path != "", Readable: path != "",
	}
	if path == "" {
		src.ParseError = "无法定位应用数据目录"
		return src
	}
	info, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			src.Exists = false
			src.Notes = "尚未同步模型目录 v2（沿用内置表）"
			return src
		}
		src.Readable = false
		src.ParseError = err.Error()
		return src
	}
	src.Exists = true
	src.Bytes = info.Size()
	if info.IsDir() {
		src.Readable = false
		src.ParseError = "缓存路径是目录而不是文件"
		return src
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		src.Readable = false
		src.ParseError = err.Error()
		return src
	}
	var envelope struct {
		SourceKey string          `json:"sourceKey"`
		Revision  json.Number     `json:"revision"`
		FetchedAt int64           `json:"fetchedAt"`
		Text      json.RawMessage `json:"text"`
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&envelope); err != nil {
		src.ParseError = "封装不是合法 JSON：" + err.Error()
		return src
	}
	revision, revErr := strconv.ParseInt(envelope.Revision.String(), 10, 64)
	if envelope.SourceKey == "" || revErr != nil || revision <= 0 || envelope.FetchedAt <= 0 {
		src.ParseError = "封装缺少来源键 / revision / 缓存时间"
		return src
	}
	src.Contributes = []string{}
	src.Notes = fmt.Sprintf("revision %d · 缓存时间 %s", revision, time.Unix(envelope.FetchedAt, 0).Format("2006-01-02 15:04:05"))
	return src
}

func (src ConfigSources) mcpSources(root string) []configdiag.Source {
	user := probeJSONSource("mcp_config", "MCP 服务器（用户配置）", filepath.Join(root, "mcp.json"), "mcp-server")
	user.Rank(40)
	if user.Exists && user.Readable && user.ParseError == "" {
		if names, err := src.MCPServerNames(root); err == nil {
			user.Contributes = names
		}
		user.Notes = fmt.Sprintf("%d 个服务器；与内置示例同名时以本文件为准", len(user.Contributes))
	}
	samples := configdiag.Source{
		ID: "mcp_builtin_samples", Label: "内置 MCP 示例脚本", Path: "(编译内置)",
		Namespace: "mcp-server", Exists: true, Readable: true,
	}
	samples.Rank(60)
	samples.Contributes = src.MCPSampleNames()
	samples.Notes = fmt.Sprintf("%d 个示例；同名服务器被 mcp.json 盖掉", len(samples.Contributes))
	return []configdiag.Source{user, samples}
}

func (src ConfigSources) projectRulesSource(cwd string) configdiag.Source {
	rules := configdiag.Source{
		ID: "project_rules", Label: "工作区 AI 权限规则（deny / allow / ask）", Namespace: "project-rules",
	}
	rules.Rank(50)
	path, err := src.ProjectRulesPath(cwd)
	if err != nil {
		rules.ParseError = err.Error()
		return rules
	}
	probed := probeJSONSource("project_rules", rules.Label, path, "project-rules")
	probed.Rank(50)
	probed.Notes = "规则文件按工作区走：换仓库就是另一份，不受应用配置影响"
	return probed
}

func (src ConfigSources) envVarsSource() configdiag.Source {
	env := configdiag.Source{
		ID: "env_vars", Label: "AI 托管环境变量（注入子进程）", Path: src.EnvironmentPath(), Namespace: "env",
		Exists: true, Readable: true,
	}
	env.Rank(70)
	snap, err := src.ReadEnvironment()
	if err != nil {
		env.ParseError = err.Error()
		return env
	}
	if snap != nil {
		env.Contributes = snap.EnabledNames
		env.Encrypted = snap.Encrypted
		env.Notes = fmt.Sprintf("启用 %d 个；同名键覆盖系统环境变量（值不输出）", len(env.Contributes))
	}
	if env.Contributes == nil {
		env.Contributes = []string{}
	}
	return env
}

// skillSources 列出技能扫描的各级根目录（同名技能按此顺序前者赢）。
// container 是工作区数据容器（A 类落点）：工作区技能目录随它走；
// .agents/skills、应用数据与用户主目录各级是 B/C 类，固定不动。
func (src ConfigSources) skillSources(root, cwd, container string) []configdiag.Source {
	specs := []struct {
		id    string
		path  string
		rank  int
		label string
	}{
		// 排名分段：0–99 是「一份配置一个归属」的来源，100+ 留给技能各级根——
		// 命名空间内才是覆盖关系，但排名会全局排序显示，混段会让人误读成跨域冲突。
		{"skill_workspace_cadt", filepath.Join(dataRootOf(cwd, container), "skills"), 110, "工作区 .cadt/skills"},
		{"skill_workspace_agents", filepath.Join(cwd, ".agents", "skills"), 120, "工作区 .agents/skills"},
		{"skill_appdata", filepath.Join(root, "ai-skills"), 130, "应用数据 ai-skills"},
		{"skill_home_agents", homePath(".agents", "skills"), 140, "用户主目录 .agents/skills"},
		{"skill_home_claude", homePath(".claude", "skills"), 150, "用户主目录 .claude/skills"},
	}
	out := []configdiag.Source{}
	for _, spec := range specs {
		src := configdiag.Source{
			ID: spec.id, Label: spec.label, Path: spec.path, Namespace: "skill",
			Exists: dirExists(spec.path), Readable: true, Contributes: subDirNames(spec.path),
		}
		src.Rank(spec.rank)
		out = append(out, src)
	}
	builtin := configdiag.Source{
		ID: "skill_builtin", Label: "随版本内嵌技能", Path: "(编译内置 " + skillsBuiltinSource + ")",
		Namespace: "skill", Exists: true, Readable: true, Contributes: embeddedSkillNames(src.EmbeddedSkills),
	}
	builtin.Rank(160)
	builtin.Notes = "内置技能不受用户预算限制；同名时被上面各级盖掉"
	return append(out, builtin)
}

// memoryFiles 列出记忆索引的两个作用域：工作区（A 类，随数据容器）与应用数据（C 类，固定）。
func memoryFiles(cwd, root, container string) []configdiag.MemoryFile {
	workspace := filepath.Join(dataRootOf(cwd, container), "memory", memoryIndexName)
	app := filepath.Join(root, "ai-memory", memoryIndexName)
	return []configdiag.MemoryFile{
		probeMemoryFile(workspace, "workspace", cwd, false),
		probeMemoryFile(app, "app", cwd, true),
	}
}

func probeMemoryFile(path, kind, scope string, outside bool) configdiag.MemoryFile {
	item := configdiag.MemoryFile{
		Path: path, Source: kind, ScopePath: scope, OutsideProject: outside,
		Contributes: "记忆索引（<memory> 段）",
	}
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return item
	}
	item.Exists = true
	data, rErr := os.ReadFile(path)
	if rErr != nil {
		item.Contributes = "记忆索引读取失败：" + rErr.Error()
		return item
	}
	item.Entries = countIndexEntries(string(data))
	return item
}

// ---- 探测小工具 ----

func probeJSONSource(id, label, path, namespace string) configdiag.Source {
	// Readable 先置真：只有 stat / open / 读真的失败才翻假（探测函数不能把没试读当成读不了）。
	src := configdiag.Source{ID: id, Label: label, Path: path, Namespace: namespace, Exists: path != "", Readable: path != ""}
	if path == "" {
		src.ParseError = "无法定位应用数据目录"
		return src
	}
	info, err := os.Stat(path)
	if err != nil {
		src.Exists = false
		if os.IsNotExist(err) {
			src.Contributes = []string{}
			return src
		}
		src.Readable = false
		src.ParseError = err.Error()
		return src
	}
	src.Bytes = info.Size()
	data, rErr := os.ReadFile(path)
	if rErr != nil {
		src.Readable = false
		src.ParseError = rErr.Error()
		return src
	}
	var parsed map[string]any
	if uErr := json.Unmarshal(data, &parsed); uErr != nil {
		src.ParseError = uErr.Error()
		src.Contributes = []string{}
		return src
	}
	src.Contributes = mapKeys(parsed)
	return src
}

func mapKeys(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func jsonTopKeys(value any) []string {
	data, err := json.Marshal(value)
	if err != nil {
		return nil
	}
	var parsed map[string]any
	if json.Unmarshal(data, &parsed) != nil {
		return nil
	}
	return mapKeys(parsed)
}

func subDirNames(dir string) []string {
	out := []string{}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return out
	}
	for _, entry := range entries {
		if entry.IsDir() {
			out = append(out, entry.Name())
		}
	}
	sort.Strings(out)
	return out
}

// embeddedSkillNames 从内嵌 FS 列技能目录名。
// embedded 由调用方传入（生产传 skills.Embedded，测试传 fstest.MapFS）：embed.FS 由**根包**
// 的 embed_assets.go 在 init 里注入，本包的测试进程里它永远是 nil，直接读会 panic。
func embeddedSkillNames(embedded fs.FS) []string {
	out := []string{}
	if embedded == nil {
		return out
	}
	entries, err := fs.ReadDir(embedded, skillsBuiltinSource)
	if err != nil {
		return out
	}
	for _, entry := range entries {
		if entry.IsDir() {
			out = append(out, entry.Name())
		}
	}
	sort.Strings(out)
	return out
}

// countIndexEntries 数记忆索引里 `- [..]` 形态的条目行。
func countIndexEntries(text string) int {
	count := 0
	for _, line := range strings.Split(text, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "- [") {
			count++
		}
	}
	return count
}

func dirExists(path string) bool {
	if strings.TrimSpace(path) == "" {
		return false
	}
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

func homePath(parts ...string) string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(append([]string{home}, parts...)...)
}

func fmtCount(n int, names []string) string {
	if n == 0 {
		return "0 个"
	}
	if len(names) > 4 {
		names = names[:4]
		return fmt.Sprintf("%d 个（%s …）", n, strings.Join(names, ", "))
	}
	return fmt.Sprintf("%d 个（%s）", n, strings.Join(names, ", "))
}
