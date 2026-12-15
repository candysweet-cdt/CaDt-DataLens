package plugins

import (
	"archive/zip"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	neturl "net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"datalens/internal/appdata"
	"datalens/internal/executil"
	"datalens/internal/fsops"
	"datalens/internal/runtimehint"
	"datalens/internal/vercmp"
)

const (
	pluginManifestName = "plugin.json"
	pluginDefaultEntry = "main.js"
	pluginEntryMaxSize = int64(2 << 20)  // 入口 JS 上限 2 MB
	pluginZipMaxSize   = int64(64 << 20) // 解压总量上限 64 MB
	pluginZipMaxFiles  = 1000
	pluginIconMaxSize  = int64(128 << 10) // 图标上限 128 KB
	pluginAssetMaxSize = int64(16 << 20)  // 图片资产上限 16 MB
	// 数据/模型类资产上限 512 MB（作者拍板）：命令分类器 ONNX 插件的 model_quantized.onnx
	// ≈ 22MB（原 16MB 图片上限把模型挡在 readAsset 之外，语义层静默熔断退化
	// 为线性层）；给足余量避免下次换更大的模型又触顶。zip 总量上限 64MB 由安装侧兜底，
	// 大模型只能走「首启按需下载到插件目录」路线，不受此限约束。
	pluginDataAssetMaxSize = int64(512 << 20)
)

var pluginAssetMimeTypes = map[string]string{
	".png":  "image/png",
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".gif":  "image/gif",
	".webp": "image/webp",
	".bmp":  "image/bmp",
	".svg":  "image/svg+xml",
}

// 数据/模型类资产（与图片共用 ReadPluginAsset 通道）：tokenizer.json / ort.min.js /
// worker.js / model_quantized.onnx 等。扩展名进白名单才可读，防插件目录被当任意文件源。
var pluginDataAssetMimeTypes = map[string]string{
	".json": "application/json",
	".js":   "text/javascript",
	".mjs":  "text/javascript",
	".wasm": "application/wasm",
	".onnx": "application/octet-stream",
	".bin":  "application/octet-stream",
	".gguf": "application/octet-stream",
	".txt":  "text/plain",
	".md":   "text/markdown",
	".csv":  "text/csv",
	".yaml": "text/yaml",
	".yml":  "text/yaml",
}

var (
	pluginIdPattern      = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)
	pluginVersionPattern = regexp.MustCompile(`^\d+(\.\d+){0,2}$`)
)

// ===== 清单数据类型与路径模式配置 =====
type pluginManifest struct {
	Id            string   `json:"id"`
	Name          string   `json:"name"`
	Version       string   `json:"version,omitempty"`
	Author        string   `json:"author"`
	Description   string   `json:"description,omitempty"`
	Entry         string   `json:"entry,omitempty"`
	Extensions    []string `json:"extensions,omitempty"`
	Homepage      string   `json:"homepage,omitempty"`
	Repository    string   `json:"repository,omitempty"`
	License       string   `json:"license,omitempty"`
	Keywords      []string `json:"keywords,omitempty"`
	MinAppVersion string   `json:"minAppVersion,omitempty"`
	Icon          string   `json:"icon,omitempty"`
	// Dependencies 声明依赖的其他插件 id（S7）：前端按它排执行顺序，保证「提供服务的插件
	// 先 apply」。这里只做形状校验（id 合法、不依赖自己、去重），拓扑排序与缺失判定在前端
	// 完成——因为「装没装」是前端看到启用列表之后才知道的事。
	Dependencies []string `json:"dependencies,omitempty"`
}

type PluginInfo struct {
	Id            string   `json:"id"`
	Name          string   `json:"name"`
	Version       string   `json:"version,omitempty"`
	Author        string   `json:"author"`
	Description   string   `json:"description,omitempty"`
	Dir           string   `json:"dir"`
	Entry         string   `json:"entry,omitempty"`
	Extensions    []string `json:"extensions,omitempty"`
	Homepage      string   `json:"homepage,omitempty"`
	Repository    string   `json:"repository,omitempty"`
	License       string   `json:"license,omitempty"`
	Keywords      []string `json:"keywords,omitempty"`
	MinAppVersion string   `json:"minAppVersion,omitempty"`
	IconData      string   `json:"iconData,omitempty"`
	Dependencies  []string `json:"dependencies,omitempty"`
	Enabled       bool     `json:"enabled"`
	EntryOK       bool     `json:"entryOk"`
}

type PluginSource struct {
	Id           string   `json:"id"`
	Name         string   `json:"name"`
	Version      string   `json:"version,omitempty"`
	Dir          string   `json:"dir"`
	Code         string   `json:"code"`
	Dependencies []string `json:"dependencies,omitempty"`
}

// pluginsRootFor 返回插件安装根目录：portable = exe 旁 plugins，
// appdata = %APPDATA%\CandySweet\CaDt-DataLens\plugins。
func pluginsRootFor(mode string) (string, error) {
	if mode == "appdata" {
		root := appdata.Root()
		if root == "" {
			return "", appdata.ErrNoRoot
		}
		return filepath.Join(root, "plugins"), nil
	}
	exe, err := os.Executable()
	if err != nil {
		return "", fmt.Errorf("无法定位程序目录：%w", err)
	}
	return filepath.Join(filepath.Dir(exe), "plugins"), nil
}

func (pm *Manager) GetPluginsDir() (string, error) {
	return pluginsRootFor(pm.currentPathMode())
}

// ensureDir 创建插件目录（不存在时），返回目录路径。
// 刻意小写：Manager 以服务嵌入 App，导出方法会被提升成
// Wails 绑定——内部助手一律不得写成导出方法（EnsureDir 曾因此误增绑定）。
func (pm *Manager) ensureDir() (string, error) {
	dir, err := pluginsRootFor(pm.currentPathMode())
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", fmt.Errorf("无法创建插件目录：%w", err)
	}
	return dir, nil
}

// GetPluginsPathMode 返回当前插件目录模式（portable / appdata），供设置面板回显。
func (pm *Manager) GetPluginsPathMode() string {
	mode := pm.currentPathMode()
	if mode != "appdata" {
		return "portable"
	}
	return mode
}

func (pm *Manager) SetPluginsPathMode(mode string) error {
	if mode != "appdata" {
		mode = "portable"
	}
	return pm.savePathMode(mode)
}

// ===== 清单与静态资源读取 =====
func readPluginManifest(dir string) (*pluginManifest, error) {
	raw, err := os.ReadFile(filepath.Join(dir, pluginManifestName))
	if err != nil {
		return nil, fmt.Errorf("读取 %s 失败：%w", pluginManifestName, err)
	}
	var m pluginManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("%s 不是有效的插件清单：%w", pluginManifestName, err)
	}
	if !pluginIdPattern.MatchString(strings.TrimSpace(m.Id)) {
		return nil, fmt.Errorf("插件 id 无效（只允许小写字母、数字和连字符）：%q", m.Id)
	}
	if strings.TrimSpace(m.Name) == "" {
		return nil, fmt.Errorf("插件 %s 缺少名称", m.Id)
	}
	if strings.TrimSpace(m.Author) == "" {
		return nil, fmt.Errorf("插件 %s 缺少作者（author）", m.Id)
	}
	for _, url := range []string{m.Homepage, m.Repository} {
		if url != "" && !strings.HasPrefix(url, "http://") && !strings.HasPrefix(url, "https://") {
			return nil, fmt.Errorf("插件 %s 的链接必须以 http(s):// 开头：%q", m.Id, url)
		}
	}
	if m.MinAppVersion != "" && !pluginVersionPattern.MatchString(strings.TrimSpace(m.MinAppVersion)) {
		return nil, fmt.Errorf("插件 %s 的 minAppVersion 格式无效（如 1.0.0）：%q", m.Id, m.MinAppVersion)
	}
	m.Id = strings.TrimSpace(m.Id)
	m.Author = strings.TrimSpace(m.Author)
	m.MinAppVersion = strings.TrimSpace(m.MinAppVersion)
	// 依赖声明归一（S7）：去空白、去重、保序。形状错误在装载期就拒——等到前端拓扑排序
	// 再报错，用户看到的是「插件被跳过」而不是「清单写错了」，定位成本差一个数量级。
	if len(m.Dependencies) > 0 {
		seen := make(map[string]bool, len(m.Dependencies))
		normalized := make([]string, 0, len(m.Dependencies))
		for _, dep := range m.Dependencies {
			depId := strings.TrimSpace(dep)
			if depId == "" {
				continue
			}
			if !pluginIdPattern.MatchString(depId) {
				return nil, fmt.Errorf("插件 %s 的依赖 id 无效（只允许小写字母、数字和连字符）：%q", m.Id, dep)
			}
			if depId == m.Id {
				return nil, fmt.Errorf("插件 %s 不能依赖自己", m.Id)
			}
			if seen[depId] {
				continue
			}
			seen[depId] = true
			normalized = append(normalized, depId)
		}
		m.Dependencies = normalized
	}
	m.Entry = strings.TrimSpace(m.Entry)
	if m.Entry == "" {
		m.Entry = pluginDefaultEntry
	}
	// entry 必须落在插件目录内且真实存在
	entryPath := filepath.Join(dir, filepath.FromSlash(m.Entry))
	rel, relErr := filepath.Rel(dir, entryPath)
	if relErr != nil || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
		return nil, fmt.Errorf("插件 %s 的入口文件路径越界：%s", m.Id, m.Entry)
	}
	if info, err := os.Stat(entryPath); err != nil || info.IsDir() {
		return nil, fmt.Errorf("插件 %s 的入口文件不存在：%s", m.Id, m.Entry)
	}
	// 图标可选：相对路径、目录内、png/jpg/svg、≤128KB
	if m.Icon != "" {
		iconPath := filepath.Join(dir, filepath.FromSlash(m.Icon))
		relIcon, relErr := filepath.Rel(dir, iconPath)
		if relErr != nil || strings.HasPrefix(relIcon, "..") || filepath.IsAbs(relIcon) {
			return nil, fmt.Errorf("插件 %s 的图标路径越界：%s", m.Id, m.Icon)
		}
		ext := strings.ToLower(filepath.Ext(iconPath))
		if ext != ".png" && ext != ".jpg" && ext != ".jpeg" && ext != ".svg" {
			return nil, fmt.Errorf("插件 %s 的图标仅支持 png/jpg/svg：%s", m.Id, m.Icon)
		}
		if info, err := os.Stat(iconPath); err != nil || info.IsDir() || info.Size() > pluginIconMaxSize {
			return nil, fmt.Errorf("插件 %s 的图标不存在或超过 %d KB：%s", m.Id, pluginIconMaxSize/(1<<10), m.Icon)
		}
	}
	return &m, nil
}

// ReadPluginAsset 读取插件目录内的资产并转为 data URL。
// relPath 相对插件目录，支持图片（16MB 上限）与数据/模型文件（512MB 上限），
// 且不允许越出插件目录。
func (pm *Manager) ReadPluginAsset(id, relPath string) (string, error) {
	id = strings.TrimSpace(id)
	if !pluginIdPattern.MatchString(id) {
		return "", fmt.Errorf("插件 id 无效：%q", id)
	}
	rel := strings.TrimSpace(strings.ReplaceAll(relPath, "\\", "/"))
	if rel == "" {
		return "", fmt.Errorf("资产路径为空")
	}
	if strings.Contains(rel, "\x00") || strings.HasPrefix(rel, "/") {
		return "", fmt.Errorf("资产路径无效：%q", relPath)
	}
	for _, seg := range strings.Split(rel, "/") {
		if seg == "" || seg == "." || seg == ".." || strings.Contains(seg, ":") {
			return "", fmt.Errorf("资产路径无效：%q", relPath)
		}
	}
	ext := strings.ToLower(filepath.Ext(rel))
	mime, ok := pluginAssetMimeTypes[ext]
	maxSize := pluginAssetMaxSize
	if !ok {
		mime, ok = pluginDataAssetMimeTypes[ext]
		maxSize = pluginDataAssetMaxSize
	}
	if !ok {
		return "", fmt.Errorf("资产仅支持图片或数据文件格式：%s", relPath)
	}
	root, err := pluginsRootFor(pm.currentPathMode())
	if err != nil {
		return "", err
	}
	pluginDir := filepath.Join(root, id)
	if info, statErr := os.Stat(pluginDir); statErr != nil || !info.IsDir() {
		return "", fmt.Errorf("插件不存在：%s", id)
	}
	if info, statErr := os.Stat(filepath.Join(pluginDir, pluginManifestName)); statErr != nil || info.IsDir() {
		return "", fmt.Errorf("插件不存在：%s", id)
	}
	realDir, err := filepath.EvalSymlinks(pluginDir)
	if err != nil {
		return "", fmt.Errorf("读取插件目录失败：%w", err)
	}
	realTarget, err := filepath.EvalSymlinks(filepath.Join(pluginDir, filepath.FromSlash(rel)))
	if err != nil {
		return "", fmt.Errorf("资产不存在：%s", relPath)
	}
	inside, err := filepath.Rel(realDir, realTarget)
	if err != nil || inside == ".." || strings.HasPrefix(inside, ".."+string(os.PathSeparator)) || filepath.IsAbs(inside) {
		return "", fmt.Errorf("资产路径越界：%s", relPath)
	}
	info, err := os.Stat(realTarget)
	if err != nil || !info.Mode().IsRegular() {
		return "", fmt.Errorf("资产不存在：%s", relPath)
	}
	if info.Size() > maxSize {
		return "", fmt.Errorf("资产过大（超过 %d MB）", maxSize/(1<<20))
	}
	raw, err := os.ReadFile(realTarget)
	if err != nil {
		return "", fmt.Errorf("读取资产失败：%w", err)
	}
	return "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(raw), nil
}

// pluginIconData 读取插件图标并转为 data URL；无图标时返回空串。
func pluginIconData(dir string, m *pluginManifest) string {
	if m.Icon == "" {
		return ""
	}
	iconPath := filepath.Join(dir, filepath.FromSlash(m.Icon))
	raw, err := os.ReadFile(iconPath)
	if err != nil || int64(len(raw)) > pluginIconMaxSize {
		return ""
	}
	var mime string
	switch strings.ToLower(filepath.Ext(iconPath)) {
	case ".png":
		mime = "image/png"
	case ".jpg", ".jpeg":
		mime = "image/jpeg"
	case ".svg":
		mime = "image/svg+xml"
	default:
		return ""
	}
	return "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(raw)
}

// ===== 本地枚举与安装（文件夹 / ZIP） =====
func listPluginsAt(root string, disabled map[string]bool) ([]*PluginInfo, error) {
	entries, err := os.ReadDir(root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []*PluginInfo{}, nil
		}
		return nil, err
	}
	plugins := []*PluginInfo{}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		dir := filepath.Join(root, entry.Name())
		m, err := readPluginManifest(dir)
		if err != nil {
			continue // 非法目录跳过
		}
		entryPath := filepath.Join(dir, filepath.FromSlash(m.Entry))
		entryOK := false
		if info, statErr := os.Stat(entryPath); statErr == nil && !info.IsDir() && info.Size() <= pluginEntryMaxSize {
			entryOK = true
		}
		plugins = append(plugins, &PluginInfo{
			Id:            m.Id,
			Name:          m.Name,
			Version:       m.Version,
			Author:        m.Author,
			Description:   m.Description,
			Dir:           dir,
			Entry:         m.Entry,
			Extensions:    m.Extensions,
			Homepage:      m.Homepage,
			Repository:    m.Repository,
			License:       m.License,
			Keywords:      m.Keywords,
			MinAppVersion: m.MinAppVersion,
			IconData:      pluginIconData(dir, m),
			Dependencies:  m.Dependencies,
			Enabled:       !disabled[m.Id],
			EntryOK:       entryOK,
		})
	}
	sort.Slice(plugins, func(i, j int) bool { return plugins[i].Id < plugins[j].Id })
	return plugins, nil
}

// pluginDirLocks 是「写某个插件目录」的互斥表（dest → *sync.Mutex）。
//
// 为什么必须有：installPluginAt 的判重是「先 Stat 再 CopyTree」，中间有窗口——
// 多窗口各点一次安装、或安装中关掉插件中心再打开重点（进度行已清、按钮回到「安装」），
// 两条路径都会看到「目录不存在」，然后同时往同一个 dest 里拷，结果是一个半残缺的插件目录。
// 安装最长可达数分钟，这个窗口不算窄。锁按 dest 路径分，不同插件互不阻塞。
var pluginDirLocks sync.Map

// lockPluginDir 取某插件目录的写锁，返回解锁函数。
// key 做 Clean + 小写归一：安装侧用 Join(root,id)、更新侧用 listPluginsAt 给的 Dir，
// 两者在 Windows 上可能大小写或分隔符写法不同，不归一会锁成两把（等于没锁）。
func lockPluginDir(dest string) func() {
	key := strings.ToLower(filepath.Clean(dest))
	v, _ := pluginDirLocks.LoadOrStore(key, &sync.Mutex{})
	mu := v.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}

func installPluginAt(root, srcDir string) (*PluginInfo, error) {
	m, err := readPluginManifest(srcDir)
	if err != nil {
		return nil, err
	}
	dest := filepath.Join(root, m.Id)
	unlock := lockPluginDir(dest)
	defer unlock()
	if _, err := os.Stat(dest); err == nil {
		return nil, fmt.Errorf("插件 %s（%s）已存在，请先删除再安装", m.Id, m.Name)
	}
	if err := os.MkdirAll(root, 0755); err != nil {
		return nil, err
	}
	info, err := os.Stat(srcDir)
	if err != nil {
		return nil, err
	}
	if err := fsops.CopyTree(srcDir, dest, info); err != nil {
		os.RemoveAll(dest)
		return nil, fmt.Errorf("复制插件文件失败：%w", err)
	}
	entryOK := false
	if stat, statErr := os.Stat(filepath.Join(dest, filepath.FromSlash(m.Entry))); statErr == nil && !stat.IsDir() {
		entryOK = stat.Size() <= pluginEntryMaxSize
	}
	return &PluginInfo{
		Id:            m.Id,
		Name:          m.Name,
		Version:       m.Version,
		Author:        m.Author,
		Description:   m.Description,
		Dir:           dest,
		Entry:         m.Entry,
		Extensions:    m.Extensions,
		Homepage:      m.Homepage,
		Repository:    m.Repository,
		License:       m.License,
		Keywords:      m.Keywords,
		MinAppVersion: m.MinAppVersion,
		IconData:      pluginIconData(dest, m),
		Enabled:       true,
		EntryOK:       entryOK,
	}, nil
}

// extractPluginZip 把 zip 解压到 dest，返回包含 plugin.json 的目录。
func extractPluginZip(zipPath, dest string) (string, error) {
	reader, err := zip.OpenReader(zipPath)
	if err != nil {
		return "", fmt.Errorf("无法读取 zip 文件：%w", err)
	}
	defer reader.Close()
	if len(reader.File) > pluginZipMaxFiles {
		return "", fmt.Errorf("压缩包文件数超过 %d，拒绝解压", pluginZipMaxFiles)
	}
	var total int64
	for _, f := range reader.File {
		name := f.Name
		slashed := filepath.ToSlash(name)
		if strings.Contains(slashed, "\\") || strings.HasPrefix(slashed, "/") || strings.Contains(slashed, "//") {
			return "", fmt.Errorf("压缩包含非法路径：%q", name)
		}
		for _, seg := range strings.Split(slashed, "/") {
			if seg == "" || seg == ".." || seg == "." || strings.Contains(seg, ":") {
				return "", fmt.Errorf("压缩包含非法路径：%q", name)
			}
		}
		if f.Mode()&os.ModeDir != 0 || strings.HasSuffix(name, "/") {
			if err := os.MkdirAll(filepath.Join(dest, filepath.FromSlash(slashed)), 0o755); err != nil {
				return "", err
			}
			continue
		}
		total += int64(f.UncompressedSize64)
		if total > pluginZipMaxSize {
			return "", fmt.Errorf("压缩包解压总量超过 %d MB，拒绝解压", pluginZipMaxSize/(1<<20))
		}
		src, err := f.Open()
		if err != nil {
			return "", err
		}
		target := filepath.Join(dest, filepath.FromSlash(slashed))
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			src.Close()
			return "", err
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
		if err != nil {
			src.Close()
			return "", err
		}
		_, err = io.Copy(out, src)
		closeErr := out.Close()
		src.Close()
		if err != nil {
			return "", err
		}
		if closeErr != nil {
			return "", closeErr
		}
	}
	// plugin.json 在包根，或在唯一顶层目录里
	if _, err := os.Stat(filepath.Join(dest, pluginManifestName)); err == nil {
		return dest, nil
	}
	top, err := os.ReadDir(dest)
	if err != nil {
		return "", err
	}
	if len(top) == 1 && top[0].IsDir() {
		sub := filepath.Join(dest, top[0].Name())
		if _, err := os.Stat(filepath.Join(sub, pluginManifestName)); err == nil {
			return sub, nil
		}
	}
	return "", fmt.Errorf("压缩包里没有找到 %s，不是有效的插件包", pluginManifestName)
}

func importPluginZipAt(root, zipPath string) (*PluginInfo, error) {
	tmp, err := os.MkdirTemp("", "cadt-plugin-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmp)
	srcDir, err := extractPluginZip(zipPath, tmp)
	if err != nil {
		return nil, err
	}
	return installPluginAt(root, srcDir)
}

// ===== 远程安装与版本更新（URL / Git） =====

// 取源两条路：优先下 zip 归档（HTTP，字节级进度，不依赖系统 git），归档不可用时回落
// git 浅克隆（私有仓库 / git@ 地址 / 归档 404）。换成这样有两条理由：
//  1. 进度：原来 CombinedOutput() 一次性等完，中间没有任何状态，前端只能干转圈；
//  2. 依赖：装插件要求先装系统 git，与「单 exe、零依赖」的第一约束冲突。
const (
	pluginProgressEmitEvery = 250 * time.Millisecond
	pluginProgressEmitBytes = 512 << 10       // 双节流，与 internal/update 的下载器同口径
	pluginArchiveTimeout    = 3 * time.Minute // 一次归档下载的预算
	// 反向重试的预算刻意更短：此时 git 已经失败过一次，用户等的时间已经很长了，
	// 再给三分钟会把最坏情况推到 7 分钟以上。
	pluginArchiveRetryTimeout = 90 * time.Second
	pluginArchiveMaxBytes     = int64(64 << 20) // 与 pluginZipMaxSize 同口径
)

// 归档下载单独一个 client：市场列表用的 marketHTTPClient 是 12 秒超时，
// 对几 MB 的插件仓库太紧（弱网会稳定超时），这里靠 ctx 控总时长。
var pluginArchiveClient = &http.Client{}

// PluginInstallProgress 插件安装 / 更新的进度事件体：phase / stage / percent 加下载字节，
// 前端据此画进度条。
type PluginInstallProgress struct {
	Phase    string `json:"phase"`            // running / done / error
	Stage    string `json:"stage,omitempty"`  // download / extract / clone
	Target   string `json:"target,omitempty"` // 插件 id 或仓库地址：前端据此找对应条目
	Received int64  `json:"received,omitempty"`
	Total    int64  `json:"total,omitempty"`
	Percent  int    `json:"percent"` // -1 = 总量未知（chunked / 无 Content-Length）
	Error    string `json:"error,omitempty"`
}

func (pm *Manager) emitInstallProgress(p PluginInstallProgress) {
	if pm.deps.Emit == nil {
		return
	}
	// 事件名写死在这里：前端 core/event-scope.ts 登记为 app 级，而契约测试按「Go 发射点
	// 行内的字面量」扫描发射集合——抽成常量会让扫描器认不出（桌面组件的安装进度事件就踩过）。
	pm.deps.Emit("plugin-install-progress", p)
}

// ===== 取消进行中的安装 / 更新 =====
//
// 一次安装最长可达几分钟（归档 3min + git 90s + 反向重试 90s）。只给一个禁用按钮让用户
// 干等是不可接受的，尤其网络卡住时。取消按 target（与进度事件同值：仓库地址或插件 id）
// 定位——前端点「取消」时把同一个 target 传回来。
var pluginInstallCancels sync.Map // target → context.CancelFunc

// registerInstallCancel 登记一次安装并返回它的 ctx；release 必须 defer 调用。
// 同一 target 已有安装在进行时直接报错：比让它俩并行去写同一个插件目录好
// （目录锁只保证不写坏，不能让第二个请求傻等几分钟再失败）。
func registerInstallCancel(target string) (context.Context, func(), error) {
	key := strings.TrimSpace(target)
	ctx, cancel := context.WithCancel(context.Background())
	if _, loaded := pluginInstallCancels.LoadOrStore(key, cancel); loaded {
		cancel()
		return nil, nil, fmt.Errorf("该插件已有安装或更新在进行中")
	}
	return ctx, func() {
		pluginInstallCancels.Delete(key)
		cancel()
	}, nil
}

// CancelPluginInstall 取消某个进行中的安装 / 更新（target 与进度事件的 target 同值）。
// 返回是否找到并取消：false 表示它已经结束（或 target 不对），前端按「已完成」处理。
func (pm *Manager) CancelPluginInstall(target string) bool {
	v, ok := pluginInstallCancels.LoadAndDelete(strings.TrimSpace(target))
	if !ok {
		return false
	}
	v.(context.CancelFunc)()
	return true
}

// installFailureProgress 构造失败相位。取消不是错误：前端文案、清理与是否重试都不同，
// 所以单独给一个 phase，别塞进 error 里让 UI 去猜字符串。
func installFailureProgress(target string, err error) PluginInstallProgress {
	if errors.Is(err, context.Canceled) {
		return PluginInstallProgress{Phase: "canceled", Target: target, Percent: -1}
	}
	return PluginInstallProgress{Phase: "error", Target: target, Percent: -1, Error: err.Error()}
}

// progressPercent 计算百分比；总长度未知返回 -1，前端按「未知总量」渲染不确定条。
func progressPercent(received, total int64) int {
	if total <= 0 {
		return -1
	}
	p := int(received * 100 / total)
	if p > 100 {
		p = 100
	}
	if p < 0 {
		p = 0
	}
	return p
}

// pluginArchiveURL 把仓库地址换算成 zip 归档直链；不认识的地址返回错误（调用方回落 git）。
// Gitee：https://gitee.com/<owner>/<repo>/repository/archive/<ref>.zip
// GitHub：https://codeload.github.com/<owner>/<repo>/zip/<ref>
// ref 缺省 HEAD——两个平台都接受它作为默认分支别名，省掉一次 default_branch 探测。
// 入参本身就是归档直链时原样返回：市场条目带的 zipUrl 由服务端按真实 default_branch 拼好，
// 用它比让客户端猜 HEAD 稳（HEAD 别名并非所有自建/镜像部署都认）。
func pluginArchiveURL(rawUrl string) (string, error) {
	s := normalizeRepoURL(rawUrl)
	if isZipArchiveURL(s) {
		return s, nil
	}
	u, err := neturl.Parse(s)
	if err != nil {
		return "", err
	}
	host := strings.ToLower(u.Host)
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(parts) < 2 || parts[0] == "" || parts[1] == "" {
		return "", fmt.Errorf("不是有效的仓库地址：%s", rawUrl)
	}
	owner, repo := parts[0], strings.TrimSuffix(parts[1], ".git")
	switch {
	case host == "gitee.com":
		// 实测（2026-12-11）：gitee 的 archive/HEAD.zip 会 302 到 blazearchive 并 200 返回 zip，
		// 但响应不带 Content-Length，进度只能是「不确定条 + 已下载字节」。
		return fmt.Sprintf("https://gitee.com/%s/%s/repository/archive/HEAD.zip", owner, repo), nil
	case host == "github.com":
		// 实测（2026-12-11）：codeload …/zip/HEAD 与 <site>/archive/HEAD.zip 都是 404——
		// GitHub 不认 HEAD 这个 ref，必须给具体分支。手填地址没有分支信息，直接报错让调用方
		// 走 git（比先打一次注定 404 的请求干净）；市场条目由服务端拼好 zipUrl，不走这条换算。
		return "", fmt.Errorf("GitHub 归档需要具体分支，手填地址改走 git 克隆")
	}
	return "", fmt.Errorf("不支持的仓库域名：%s", host)
}

// isZipArchiveURL 判断入参是否已经是归档直链（市场条目带的 zipUrl，或用户直接贴的 zip 地址）。
// 认两种形状：以 .zip 结尾，或 GitHub codeload 的 /zip/ 路径（它不一定带 .zip 后缀）。
//
// 白名单是必须的：应用会拿这个地址直接下压缩包并解压执行，放行任意 .zip 等于把「装什么」
// 的决定权交给一个可被替换的 URL。只接受 https + 已知托管域名——自建 GitLab 的 zip 直链
// 因此走不通，那种情况请填仓库地址（走 git）。
func isZipArchiveURL(s string) bool {
	u, err := neturl.Parse(s)
	if err != nil || !strings.EqualFold(u.Scheme, "https") {
		return false
	}
	host := strings.ToLower(u.Host)
	if host != "gitee.com" && host != "codeload.github.com" && host != "github.com" {
		return false
	}
	lower := strings.ToLower(s)
	return strings.HasSuffix(lower, ".zip") || (host == "codeload.github.com" && strings.Contains(lower, "/zip/"))
}

// repoURLFromArchive 从归档直链反推仓库地址。
//
// 为什么需要：git 兜底必须拿到**仓库地址**。市场条目传下来的是 zipUrl（归档直链），
// 直接拿去 clonePluginRepo 会被补成 `…/archive/main.zip.git`，必然失败——
// 那样「归档失败 → git」在市场这条主路径上就是假的。
func repoURLFromArchive(archiveURL string) (string, error) {
	u, err := neturl.Parse(archiveURL)
	if err != nil {
		return "", err
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(parts) < 2 || parts[0] == "" || parts[1] == "" {
		return "", fmt.Errorf("无法从归档地址反推仓库：%s", archiveURL)
	}
	// 不只数段数：路径里必须有平台自己的归档标记，否则 `…/o/x.zip` 这种普通文件地址
	// 也会被当成归档、反推出一个并不存在的仓库
	lowerPath := strings.ToLower(u.Path)
	host := strings.ToLower(u.Host)
	switch {
	case host == "gitee.com" && strings.Contains(lowerPath, "/repository/archive/"):
		return "https://gitee.com/" + parts[0] + "/" + parts[1], nil
	case host == "codeload.github.com" && strings.Contains(lowerPath, "/zip/"):
		return "https://github.com/" + parts[0] + "/" + parts[1], nil
	case host == "github.com" && strings.Contains(lowerPath, "/archive/"):
		return "https://github.com/" + parts[0] + "/" + parts[1], nil
	}
	return "", fmt.Errorf("无法从归档地址反推仓库：%s", archiveURL)
}

// normalizeRepoURL 与 clonePluginRepo 的入参归一保持一致（git@ → https、补协议、去尾斜杠）。
func normalizeRepoURL(rawUrl string) string {
	s := strings.TrimSpace(rawUrl)
	if strings.HasPrefix(s, "git@") {
		s = strings.TrimPrefix(s, "git@")
		s = strings.Replace(s, ":", "/", 1)
		s = "https://" + s
	}
	if !strings.HasPrefix(s, "http://") && !strings.HasPrefix(s, "https://") {
		s = "https://" + strings.TrimPrefix(s, "//")
	}
	return strings.TrimRight(s, "/")
}

// fetchPluginSource 取插件源码目录（返回的 cleanup 清理临时目录）。
// 先试归档，失败回落 git 克隆；两条路的进度都推送，target 由调用方给（id 或地址）。
func (pm *Manager) fetchPluginSource(ctx context.Context, rawUrl, target string) (string, func(), error) {
	// git 兜底要的是仓库地址。入参若是归档直链（市场条目的 zipUrl），先反推回仓库，
	// 否则 clonePluginRepo 会对着 zip 地址补 .git —— 市场路径的「双向兜底」就不成立了。
	repoURL := normalizeRepoURL(rawUrl)
	if isZipArchiveURL(repoURL) {
		if derived, err := repoURLFromArchive(repoURL); err == nil {
			repoURL = derived
		} else {
			pm.logf("warn", "归档地址无法反推仓库，git 兜底将不可用：%v", err)
		}
	}
	archiveURL, archiveURLErr := pluginArchiveURL(rawUrl)
	var archiveErr error
	if archiveURLErr == nil {
		srcDir, cleanup, err := pm.fetchArchiveSource(ctx, archiveURL, target, pluginArchiveTimeout)
		if err == nil {
			return srcDir, cleanup, nil
		}
		if ctx.Err() != nil {
			return "", func() {}, ctx.Err() // 用户取消：不要再去试 git
		}
		archiveErr = err
		// 归档不可用不算失败：私有仓库 / 归档尚未生成时 git 仍然拿得到
		pm.logf("warn", "插件归档下载失败，回退 git 克隆：%v", err)
	} else {
		pm.logf("info", "仓库地址无法换算归档直链（%v），直接走 git 克隆", archiveURLErr)
	}

	pm.emitInstallProgress(PluginInstallProgress{Phase: "running", Stage: "clone", Target: target, Percent: -1})
	srcDir, cleanup, gitErr := clonePluginRepo(ctx, repoURL)
	if gitErr == nil {
		return srcDir, cleanup, nil
	}
	if ctx.Err() != nil {
		return "", func() {}, ctx.Err() // 取消后不再反向重试
	}

	// 两路都失败。反向再试一次归档只在「首次归档失败是瞬时错误」时才有意义：
	// 超时 / 连接断开 / 5xx 可能是网络抖动，git 走不通而归档这一路此刻可能已恢复；
	// 404 / 401 / 403 是确定性失败，重试必然再失败，白等一轮超时。
	// 重试用更短的预算（90s），否则最坏等待会被推到 7 分钟以上。
	var retryErr error
	if archiveErr != nil && isTransientArchiveError(archiveErr) {
		pm.logf("warn", "git 克隆失败（%v），归档首次为瞬时错误，反向重试一次", gitErr)
		var retryDir string
		var retryCleanup func()
		if retryDir, retryCleanup, retryErr = pm.fetchArchiveSource(ctx, archiveURL, target, pluginArchiveRetryTimeout); retryErr == nil {
			return retryDir, retryCleanup, nil
		}
	}
	// 失败原因三路都带上：只报首次归档 + git 时，重试那次的结论（比如重试后变成 404）
	// 会丢，排障时看不出「到底哪一步变了」
	if archiveErr != nil {
		if retryErr != nil {
			return "", func() {}, fmt.Errorf("归档下载失败（%v）；git 克隆（%s）失败：%w；反向重试仍失败：%v", archiveErr, repoURL, gitErr, retryErr)
		}
		return "", func() {}, fmt.Errorf("归档下载失败（%v）；git 克隆（%s）失败：%w", archiveErr, repoURL, gitErr)
	}
	return "", func() {}, fmt.Errorf("git 克隆（%s）失败：%w（该仓库地址也无法换算归档直链：%v）", repoURL, gitErr, archiveURLErr)
}

// archiveHTTPError 是归档请求的非 200 响应。单独成型而不是 fmt.Errorf，
// 是为了让「要不要反向重试」能按状态码判定（5xx 可重试，401/403/404 不可）。
type archiveHTTPError struct{ status int }

func (e *archiveHTTPError) Error() string {
	return fmt.Sprintf("归档不可用（HTTP %d）", e.status)
}

// isTransientArchiveError 归档失败是否值得再试一次。
// 判据只认「可能自己恢复」的几类：5xx、超时、连接错误、读到一半断流。
// 其余（401/403/404、非 http 协议、解压失败）都当确定性失败，不重试。
//
// 用户主动取消**不算**瞬时错误：把 context.Canceled 当可重试会让「取消」这把刚关上的门
// 又被自己推开——取消后应该立刻收工，不是再等 90 秒重试一轮。
func isTransientArchiveError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.Canceled) {
		return false
	}
	var httpErr *archiveHTTPError
	if errors.As(err, &httpErr) {
		return httpErr.status >= 500
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var netErr net.Error
	if errors.As(err, &netErr) {
		return netErr.Timeout() || netErr.Temporary()
	}
	// 只认「读到一半断流」。不要把 io.EOF 也算进来：正常读完是我们自己 break 掉的，
	// 而 io.EOF 一旦出现在错误链上，更可能是「响应体为空」这类确定性失败。
	return errors.Is(err, io.ErrUnexpectedEOF)
}

func (pm *Manager) fetchArchiveSource(ctx context.Context, archiveURL, target string, timeout time.Duration) (string, func(), error) {
	tmp, err := os.MkdirTemp("", "cadt-plugin-archive-")
	if err != nil {
		return "", func() {}, err
	}
	cleanup := func() { _ = os.RemoveAll(tmp) }
	zipPath := filepath.Join(tmp, "plugin.zip")
	if err := pm.downloadPluginArchive(ctx, archiveURL, zipPath, target, timeout); err != nil {
		cleanup()
		return "", func() {}, err
	}
	pm.emitInstallProgress(PluginInstallProgress{Phase: "running", Stage: "extract", Target: target, Percent: -1})
	srcDir, err := extractPluginZip(zipPath, filepath.Join(tmp, "src"))
	if err != nil {
		cleanup()
		return "", func() {}, err
	}
	return srcDir, cleanup, nil
}

// downloadPluginArchive 下载 zip 归档到 zipPath，按字节双阈值节流推送进度。
// parent 用于取消与总预算：取消传上来时返回 context.Canceled（不是超时，也不是下载失败）。
func (pm *Manager) downloadPluginArchive(parent context.Context, archiveURL, zipPath, target string, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	// fail 统一收口「上下文已结束」：取消要原样返回 context.Canceled（上层据此推 canceled 相位
	// 并且不再反向重试），超时给一句人话（error 链里保留 DeadlineExceeded 供瞬时判定）。
	fail := func(err error) error {
		if ctx.Err() == nil {
			return err
		}
		if errors.Is(ctx.Err(), context.Canceled) {
			return context.Canceled
		}
		return fmt.Errorf("下载超时（%s）：%w", timeout, ctx.Err())
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, archiveURL, nil)
	if err != nil {
		return fmt.Errorf("归档地址无效：%w", err)
	}
	req.Header.Set("User-Agent", pluginMarketUserAgent)
	res, err := pluginArchiveClient.Do(req)
	if err != nil {
		return fail(fmt.Errorf("下载失败：%w", err))
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return &archiveHTTPError{status: res.StatusCode}
	}
	out, err := os.Create(zipPath)
	if err != nil {
		return fmt.Errorf("无法写入临时文件：%w", err)
	}
	total := res.ContentLength
	buf := make([]byte, 256<<10)
	var received int64
	lastEmit := time.Now()
	var lastBytes int64
	push := func(force bool) {
		if !force && received-lastBytes < pluginProgressEmitBytes && time.Since(lastEmit) < pluginProgressEmitEvery {
			return
		}
		lastEmit, lastBytes = time.Now(), received
		pm.emitInstallProgress(PluginInstallProgress{
			Phase: "running", Stage: "download", Target: target,
			Received: received, Total: total, Percent: progressPercent(received, total),
		})
	}
	push(true)
	for {
		n, readErr := res.Body.Read(buf)
		if n > 0 {
			if _, werr := out.Write(buf[:n]); werr != nil {
				_ = out.Close()
				return fail(fmt.Errorf("写入归档失败：%w", werr))
			}
			received += int64(n)
			if received > pluginArchiveMaxBytes {
				_ = out.Close()
				return fmt.Errorf("归档超过 %d MB 上限，已中止下载", pluginArchiveMaxBytes>>20)
			}
			push(false)
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			_ = out.Close()
			// 取消时 Read 往往返回 "context canceled" 或连接被断，统一还原成 context.Canceled
			return fail(fmt.Errorf("下载中断：%w", readErr))
		}
	}
	if err := out.Close(); err != nil {
		return fmt.Errorf("保存归档失败：%w", err)
	}
	push(true)
	return nil
}

// InstallPluginFromUrl 从仓库地址安装插件：优先 zip 归档，失败回落 git 浅克隆。
// 失败相位由本层统一推送——内部主体保持无名返回，命名返回值会让绑定类型生成器
// 把签名判成 unknown（frontend/src/types/backend.d.ts 里退化成 Promise<[unknown, unknown]>）。
func (pm *Manager) InstallPluginFromUrl(rawUrl string) (*PluginInfo, error) {
	rawUrl = strings.TrimSpace(rawUrl)
	if rawUrl == "" {
		return nil, nil
	}
	// target 与进度事件同值：前端「取消」按钮把它原样传回 CancelPluginInstall
	ctx, release, err := registerInstallCancel(rawUrl)
	if err != nil {
		pm.emitInstallProgress(PluginInstallProgress{Phase: "error", Target: rawUrl, Percent: -1, Error: err.Error()})
		return nil, err
	}
	defer release()
	info, err := pm.installFromUrl(ctx, rawUrl)
	if err != nil {
		// 不推终态相位的话，进度条会停在最后一个百分比上，看起来像卡死。
		// 取消单独一个 phase：它不是错误，前端文案与清理都不一样。
		pm.emitInstallProgress(installFailureProgress(rawUrl, err))
		return nil, err
	}
	return info, nil
}

func (pm *Manager) installFromUrl(ctx context.Context, rawUrl string) (*PluginInfo, error) {
	root, err := pluginsRootFor(pm.currentPathMode())
	if err != nil {
		return nil, err
	}
	srcDir, cleanup, err := pm.fetchPluginSource(ctx, rawUrl, rawUrl)
	if err != nil {
		return nil, err
	}
	defer cleanup()
	// 取源阶段已推过 download / extract / clone，这里推的是「落盘到插件目录」这一步
	pm.emitInstallProgress(PluginInstallProgress{Phase: "running", Stage: "install", Target: rawUrl, Percent: -1})
	info, err := installPluginAt(root, srcDir)
	if err != nil {
		return nil, err
	}
	pm.emitInstallProgress(PluginInstallProgress{Phase: "done", Target: rawUrl, Percent: 100})
	return info, nil
}

// UpdatePluginFromUrl 拉取仓库最新版本并替换已安装的同 id 插件；失败时恢复旧版本。
// 与 InstallPluginFromUrl 同：外层统一推终态相位，主体保持无名返回。
func (pm *Manager) UpdatePluginFromUrl(id, rawUrl string) (*PluginInfo, error) {
	id = strings.TrimSpace(id)
	if !pluginIdPattern.MatchString(id) {
		err := fmt.Errorf("插件 id 无效：%q", id)
		// 早退也要推 error 相位：前端已经挂了进度行，不推就永远停在「准备下载…」
		pm.emitInstallProgress(PluginInstallProgress{Phase: "error", Target: id, Percent: -1, Error: err.Error()})
		return nil, err
	}
	ctx, release, err := registerInstallCancel(id)
	if err != nil {
		pm.emitInstallProgress(PluginInstallProgress{Phase: "error", Target: id, Percent: -1, Error: err.Error()})
		return nil, err
	}
	defer release()
	info, err := pm.updateFromUrl(ctx, id, rawUrl)
	if err != nil {
		pm.emitInstallProgress(installFailureProgress(id, err))
		return nil, err
	}
	return info, nil
}

func (pm *Manager) updateFromUrl(ctx context.Context, id, rawUrl string) (*PluginInfo, error) {
	srcDir, cleanup, err := pm.fetchPluginSource(ctx, rawUrl, id)
	if err != nil {
		return nil, err
	}
	defer cleanup()
	m, err := readPluginManifest(srcDir)
	if err != nil {
		return nil, err
	}
	if m.Id != id {
		return nil, fmt.Errorf("仓库插件 id 为 %s，与要更新的插件 %s 不一致", m.Id, id)
	}
	root, err := pluginsRootFor(pm.currentPathMode())
	if err != nil {
		return nil, err
	}
	disabled := map[string]bool{}
	for _, item := range pm.disabledPluginList() {
		disabled[item] = true
	}
	plugins, err := listPluginsAt(root, disabled)
	if err != nil {
		return nil, err
	}
	var current *PluginInfo
	for _, p := range plugins {
		if p.Id == id {
			current = p
			break
		}
	}
	if current == nil {
		return nil, fmt.Errorf("插件 %s 尚未安装", id)
	}
	if m.Version != "" && current.Version != "" && comparePluginVersion(m.Version, current.Version) <= 0 {
		return nil, fmt.Errorf("已是最新版本（当前 v%s）", current.Version)
	}
	if err := pm.replacePluginDir(current.Dir, srcDir); err != nil {
		return nil, err
	}
	pm.logf("info", "插件已更新：%s %s → %s", m.Name, current.Version, m.Version)
	pm.emitInstallProgress(PluginInstallProgress{Phase: "done", Target: id, Percent: 100})
	if refreshed, err := listPluginsAt(root, disabled); err == nil {
		for _, p := range refreshed {
			if p.Id == id {
				return p, nil
			}
		}
	}
	return &PluginInfo{
		Id: m.Id, Name: m.Name, Version: m.Version, Author: m.Author, Description: m.Description,
		Dir: current.Dir, Entry: m.Entry, Extensions: m.Extensions, Homepage: m.Homepage,
		Repository: m.Repository, License: m.License, Keywords: m.Keywords,
		MinAppVersion: m.MinAppVersion, Enabled: !disabled[id], EntryOK: true,
	}, nil
}

// clonePluginRepo 浅克隆插件仓库，返回包含 plugin.json 的目录与清理函数。
// parent 用于取消：命令用 CommandContext 起，取消时 git 子进程被 kill。
func clonePluginRepo(parent context.Context, rawUrl string) (string, func(), error) {
	urlStr := strings.TrimSpace(rawUrl)
	if urlStr == "" {
		return "", func() {}, fmt.Errorf("仓库地址为空")
	}
	if strings.HasPrefix(urlStr, "git@") {
		urlStr = strings.TrimPrefix(urlStr, "git@")
		urlStr = strings.Replace(urlStr, ":", "/", 1)
		urlStr = "https://" + urlStr
	}
	if !strings.HasPrefix(urlStr, "http://") && !strings.HasPrefix(urlStr, "https://") {
		urlStr = "https://" + strings.TrimPrefix(urlStr, "//")
	}
	urlStr = strings.TrimRight(urlStr, "/")
	if !strings.Contains(strings.TrimPrefix(strings.TrimPrefix(urlStr, "https://"), "http://"), "/") {
		return "", func() {}, fmt.Errorf("不是有效的仓库地址：%s", urlStr)
	}
	if !strings.HasSuffix(urlStr, ".git") {
		urlStr += ".git"
	}
	if _, err := exec.LookPath("git"); err != nil {
		return "", func() {}, fmt.Errorf("无法从仓库地址安装插件：%s", runtimehint.Missing("git", "从仓库地址安装插件要用它克隆"))
	}
	tmp, err := os.MkdirTemp("", "cadt-plugin-repo-")
	if err != nil {
		return "", func() {}, err
	}
	cleanup := func() { _ = os.RemoveAll(tmp) }
	ctx, cancel := context.WithTimeout(parent, 90*time.Second)
	defer cancel()
	cloneCmd := exec.CommandContext(ctx, "git", "clone", "--depth", "1", "--single-branch", urlStr, filepath.Join(tmp, "repo"))
	executil.HideCommandWindow(cloneCmd) // 防黑窗；平台差异收在 executil 里，本包保持可交叉编译
	if out, cloneErr := cloneCmd.CombinedOutput(); cloneErr != nil {
		cleanup()
		// 先判父 ctx：用户取消时 CommandContext 会 kill 进程，out 里往往只有半句 git 输出，
		// 报「克隆失败」会误导。取消就是取消，与超时（90 秒预算用完）也分开说。
		if parent.Err() != nil {
			if errors.Is(parent.Err(), context.Canceled) {
				return "", func() {}, context.Canceled
			}
			return "", func() {}, fmt.Errorf("克隆超时（90 秒）")
		}
		msg := strings.TrimSpace(string(out))
		if msg == "" {
			msg = cloneErr.Error()
		}
		return "", func() {}, fmt.Errorf("克隆失败：%s", msg)
	}
	repoDir := filepath.Join(tmp, "repo")
	var srcDir string
	if _, err := os.Stat(filepath.Join(repoDir, pluginManifestName)); err == nil {
		srcDir = repoDir
	} else {
		top, readErr := os.ReadDir(repoDir)
		if readErr == nil && len(top) == 1 && top[0].IsDir() {
			sub := filepath.Join(repoDir, top[0].Name())
			if _, err2 := os.Stat(filepath.Join(sub, pluginManifestName)); err2 == nil {
				srcDir = sub
			}
		}
	}
	if srcDir == "" {
		cleanup()
		return "", func() {}, fmt.Errorf("仓库里没有找到 %s，不是有效的插件仓库", pluginManifestName)
	}
	return srcDir, cleanup, nil
}

// replacePluginDir 用新目录内容替换已安装插件目录；失败时恢复旧内容。
// 整目录删除再复制期间打开静默门：这不是工作区破坏，别让 wipe-guard 当成文件消失。
func (pm *Manager) replacePluginDir(destDir, srcDir string) error {
	// 与安装共用同一把目录锁：更新与安装撞在同一插件上时，删旧/拷新与「判重 + 拷新」
	// 交错同样会把目录写坏
	unlock := lockPluginDir(destDir)
	defer unlock()
	defer pm.beginBulkMutate()()
	backupRoot, err := os.MkdirTemp("", "cadt-plugin-backup-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(backupRoot)
	backupDir := filepath.Join(backupRoot, "plugin")
	info, err := os.Stat(destDir)
	if err != nil {
		return fmt.Errorf("读取已安装插件失败：%w", err)
	}
	if err := fsops.CopyTree(destDir, backupDir, info); err != nil {
		return fmt.Errorf("备份当前插件失败：%w", err)
	}
	srcInfo, err := os.Stat(srcDir)
	if err != nil {
		return err
	}
	if err := os.RemoveAll(destDir); err != nil {
		return fmt.Errorf("移除旧插件失败：%w", err)
	}
	if err := fsops.CopyTree(srcDir, destDir, srcInfo); err != nil {
		_ = os.RemoveAll(destDir)
		if restoreErr := fsops.CopyTree(backupDir, destDir, info); restoreErr != nil {
			return fmt.Errorf("更新失败且恢复旧版本失败：%v（恢复错误：%v）", err, restoreErr)
		}
		return fmt.Errorf("更新失败，已恢复旧版本：%w", err)
	}
	return nil
}

// comparePluginVersion 比较数字版本号，返回 -1/0/1。
func comparePluginVersion(a, b string) int {
	return vercmp.Compare(a, b)
}

func pluginSourceAt(dir string, m *pluginManifest) (*PluginSource, error) {
	entryPath := filepath.Join(dir, filepath.FromSlash(m.Entry))
	info, err := os.Stat(entryPath)
	if err != nil {
		return nil, err
	}
	if info.Size() > pluginEntryMaxSize {
		return nil, fmt.Errorf("插件 %s 的入口文件超过 %d MB", m.Id, pluginEntryMaxSize/(1<<20))
	}
	raw, err := os.ReadFile(entryPath)
	if err != nil {
		return nil, err
	}
	return &PluginSource{
		Id:           m.Id,
		Name:         m.Name,
		Version:      m.Version,
		Dir:          dir,
		Code:         string(raw),
		Dependencies: m.Dependencies,
	}, nil
}

// ===== 对外绑定 API =====
func (pm *Manager) GetPlugins() ([]*PluginInfo, error) {
	root, err := pluginsRootFor(pm.currentPathMode())
	if err != nil {
		return nil, err
	}
	disabled := map[string]bool{}
	for _, id := range pm.disabledPluginList() {
		disabled[id] = true
	}
	return listPluginsAt(root, disabled)
}

// InstallFromFolder 把本地插件文件夹安装到当前插件目录。
func (pm *Manager) installFromFolder(dir string) (*PluginInfo, error) {
	root, err := pluginsRootFor(pm.currentPathMode())
	if err != nil {
		return nil, err
	}
	return installPluginAt(root, dir)
}

// ImportZipPaths 逐个导入插件 zip；最后一个成功安装的结果作为返回值。
func (pm *Manager) importZipPaths(paths []string) (*PluginInfo, error) {
	root, err := pluginsRootFor(pm.currentPathMode())
	if err != nil {
		return nil, err
	}
	var last *PluginInfo
	for _, path := range paths {
		installed, err := importPluginZipAt(root, path)
		if err != nil {
			return last, fmt.Errorf("%s：%w", filepath.Base(path), err)
		}
		last = installed
	}
	return last, nil
}

func (pm *Manager) DeletePlugin(id string) error {
	if !pluginIdPattern.MatchString(strings.TrimSpace(id)) {
		return fmt.Errorf("插件 id 无效：%q", id)
	}
	root, err := pluginsRootFor(pm.currentPathMode())
	if err != nil {
		return err
	}
	// 用户主动卸载：整目录删除同样打开静默门（卸载不是工作区破坏）。
	done := pm.beginBulkMutate()
	if err := os.RemoveAll(filepath.Join(root, id)); err != nil {
		done()
		return err
	}
	done()
	return pm.updateConfig(func(c *Config) {
		disabled := c.DisabledPlugins
		kept := make([]string, 0, len(disabled))
		for _, item := range disabled {
			if item != id {
				kept = append(kept, item)
			}
		}
		c.DisabledPlugins = kept
	})
}

func (pm *Manager) SetPluginEnabled(id string, enabled bool) error {
	if !pluginIdPattern.MatchString(strings.TrimSpace(id)) {
		return fmt.Errorf("插件 id 无效：%q", id)
	}
	return pm.updateConfig(func(c *Config) {
		disabled := c.DisabledPlugins
		set := map[string]bool{}
		for _, item := range disabled {
			set[item] = true
		}
		if enabled {
			delete(set, id)
		} else {
			set[id] = true
		}
		kept := make([]string, 0, len(set))
		for _, item := range disabled {
			if set[item] {
				kept = append(kept, item)
				delete(set, item)
			}
		}
		for item := range set {
			kept = append(kept, item)
		}
		sort.Strings(kept)
		c.DisabledPlugins = kept
	})
}

func (pm *Manager) GetPluginSources() ([]PluginSource, error) {
	root, err := pluginsRootFor(pm.currentPathMode())
	if err != nil {
		return nil, err
	}
	disabled := map[string]bool{}
	for _, id := range pm.disabledPluginList() {
		disabled[id] = true
	}
	plugins, err := listPluginsAt(root, disabled)
	if err != nil {
		return nil, err
	}
	sources := []PluginSource{}
	for _, p := range plugins {
		if !p.Enabled || !p.EntryOK {
			continue
		}
		// Dependencies 必须带过来：前端按它做拓扑排序。漏掉的话前端拿到的永远是空数组，
		// 「被依赖者先 apply」静默退化成「按目录名排」，inject 只能等超时。
		m := &pluginManifest{
			Id: p.Id, Name: p.Name, Version: p.Version, Entry: p.Entry,
			Dependencies: p.Dependencies,
		}
		source, err := pluginSourceAt(p.Dir, m)
		if err != nil {
			continue
		}
		sources = append(sources, *source)
	}
	return sources, nil
}
