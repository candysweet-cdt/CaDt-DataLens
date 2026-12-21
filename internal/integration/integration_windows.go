//go:build windows

package integration

import (
	"embed"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"

	"datalens/internal/appdata"
)

//go:embed icons/*.ico
var assocIconFS embed.FS

const (
	// assocProgID 是旧版统一 ProgID：保留以便清理历史注册残留，
	// GetIntegrationStatus 仍认它（新旧任一在册即视为已关联）。
	assocProgID     = "CaDt-DataLens.file"
	assocLabel      = "数据文件 (CaDt-DataLens)"
	assocProgPrefix = "CaDtDataLens."
	// assocIgnoreDefaultFlag：Windows 8+ 的 AllowSilentDefaultTakeOver（REG_NONE）。
	// 置上后，系统在确定「默认处理程序」时跳过本 ProgID，但「打开方式」菜单与
	// 对话框里仍会列出本应用。缺了它，Win11 会把第三方 ProgID 当成默认候选：
	// 系统原有的默认关联（cmdfile / batfile / JSFile …）被压掉，双击脚本弹
	// 「选择一个应用」。.cmd / .bat / .js 实测复现。
	assocIgnoreDefaultFlag = "AllowSilentDefaultTakeOver"
	shellKeyName           = "CaDt-DataLens"
	classesRoot            = `Software\Classes\`
	shellChgAssoc          = 0x08000000
	shellChgIdList         = 0x0000
)

// assocGroup 图标组：组名即 icons/<组名>.ico，exts 是该组覆盖的后缀（不带点）。
// 与 scripts/gen-assoc-icons.mjs 的 GROUPS 一一对齐（图标源同为 fileicons 主题链），
// 改后缀先改脚本重生成图标，再改这里。
type assocGroup struct {
	name string
	exts []string
}

var assocGroups = []assocGroup{
	{"json", []string{"json", "jsonc", "json5"}},
	{"jsonl", []string{"jsonl", "ndjson"}},
	{"yaml", []string{"yaml", "yml"}},
	{"xml", []string{"xml", "svg", "xsd", "xsl", "xslt"}},
	{"csv", []string{"csv", "tsv"}},
	{"toml", []string{"toml"}},
	{"ini", []string{"ini", "cfg", "conf", "properties"}},
	{"md", []string{"md", "markdown", "mdx"}},
	{"text", []string{"txt", "text"}},
	{"log", []string{"log"}},
	{"patch", []string{"patch", "diff"}},
	{"image", []string{"png", "jpg", "jpeg", "jfif", "gif", "bmp", "webp", "ico", "tif", "tiff", "avif", "heic", "heif", "psd", "raw", "cr2", "nef", "arw", "dng"}},
	{"video", []string{"mp4", "m4v", "webm", "mov", "mkv", "avi", "flv", "wmv", "mpg", "mpeg", "m2ts", "3gp", "ogv"}},
	{"audio", []string{"wav", "mp3", "ogg", "oga", "opus", "flac", "m4a", "aac", "weba", "wma"}},
	{"binary", []string{"bin", "dat", "exe", "dll", "zip", "gz"}},
	{"js", []string{"js", "mjs", "cjs", "jsx"}},
	{"ts", []string{"ts", "tsx"}},
	{"html", []string{"html", "htm"}},
	{"css", []string{"css", "scss", "less"}},
	{"py", []string{"py", "pyw"}},
	{"sh", []string{"sh", "bash", "zsh"}},
	{"ps", []string{"ps1", "psm1"}},
	{"bat", []string{"bat", "cmd"}},
	{"sql", []string{"sql"}},
	{"go", []string{"go"}},
	{"cadt", []string{"cdt"}},
	{"java", []string{"java"}},
	{"kotlin", []string{"kt", "kts"}},
	{"lua", []string{"lua"}},
	{"vue", []string{"vue"}},
	{"php", []string{"php", "php3", "php4", "php5", "phtml"}},
	{"rust", []string{"rs"}},
	{"cpp", []string{"cpp", "cc", "cxx", "c++", "hpp", "hh", "hxx", "h++", "h", "c"}},
	{"csharp", []string{"cs", "csx"}},
	{"docker", []string{"dockerfile"}},
	{"make", []string{"mk"}},
	{"cmake", []string{"cmake"}},
}

// assocExtensions 是全部已关联后缀的扁平表（由 assocGroups 展开，供撤销清理遍历）。
var assocExtensions []string

func init() {
	for _, g := range assocGroups {
		assocExtensions = append(assocExtensions, g.exts...)
	}
}

func progIDFor(ext string) string {
	return assocProgPrefix + ext
}

// iconDir 返回类型图标的解包目录（%APPDATA%\CandySweet\CaDt-DataLens\icons）。
func iconDir() (string, error) {
	root := appdata.Root()
	if root == "" {
		return "", appdata.ErrNoRoot
	}
	return filepath.Join(root, "icons"), nil
}

// ensureAssocIcons 把嵌入的 .ico 解包到应用数据目录，返回组名 → 文件路径。
// 内容未变化时跳过写入（避免无谓刷新注册表图标缓存）；解包失败回退到 exe 图标。
func ensureAssocIcons(exe string) (map[string]string, error) {
	dir, err := iconDir()
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	out := make(map[string]string, len(assocGroups))
	for _, g := range assocGroups {
		data, err := assocIconFS.ReadFile("icons/" + g.name + ".ico")
		if err != nil {
			// 嵌入产物缺失属于构建事故：回退 exe 图标保证关联可用，错误不吞。
			out[g.name] = exe
			continue
		}
		path := filepath.Join(dir, g.name+".ico")
		if old, rerr := os.ReadFile(path); rerr != nil || string(old) != string(data) {
			if werr := os.WriteFile(path, data, 0o644); werr != nil {
				return nil, werr
			}
		}
		out[g.name] = path
	}
	return out, nil
}

type IntegrationStatus struct {
	Executable     string `json:"executable"`
	FileAssoc      bool   `json:"fileAssoc"`
	ContextMenu    bool   `json:"contextMenu"`
	PathRegistered bool   `json:"pathRegistered"`
}

const (
	hwndBroadcast   = 0xFFFF
	wmSettingChange = 0x001A
	smtoAbortIfHung = 0x0002
	envSubKey       = "Environment"
)

var shChangeNotify = windows.NewLazySystemDLL("shell32.dll").NewProc("SHChangeNotify")
var regSetValueEx = windows.NewLazySystemDLL("advapi32.dll").NewProc("RegSetValueExW")
var sendMessageTimeout = windows.NewLazySystemDLL("user32.dll").NewProc("SendMessageTimeoutW")

func NotifyShell() {
	shChangeNotify.Call(shellChgAssoc, shellChgIdList, 0, 0)
}

func setNoneValue(key registry.Key, name string) error {
	namePtr, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return err
	}
	ret, _, callErr := regSetValueEx.Call(uintptr(key), uintptr(unsafe.Pointer(namePtr)), 0, uintptr(registry.NONE), 0, 0)
	if ret != 0 {
		if callErr != windows.ERROR_SUCCESS {
			return callErr
		}
		return syscall.Errno(ret)
	}
	return nil
}

// setNoneValueAt 在 path 下写一个 REG_NONE 值（值为空，存在即生效）。
func setNoneValueAt(path, name string) error {
	key, _, err := registry.CreateKey(registry.CURRENT_USER, path, registry.ALL_ACCESS)
	if err != nil {
		return err
	}
	defer key.Close()
	return setNoneValue(key, name)
}

func commandFor(exe, arg string) string {
	return fmt.Sprintf("\"%s\" \"%s\"", exe, arg)
}

func commandMatches(cmd, exe string) bool {
	if cmd == "" || exe == "" {
		return false
	}
	c := strings.ToLower(strings.ReplaceAll(cmd, `\`, `/`))
	e := strings.ToLower(strings.ReplaceAll(exe, `\`, `/`))
	return strings.Contains(c, e)
}

func readDefault(path string) string {
	key, err := registry.OpenKey(registry.CURRENT_USER, path, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer key.Close()
	value, _, err := key.GetStringValue("")
	if err != nil {
		return ""
	}
	return value
}

func setString(path, name, value string) error {
	key, _, err := registry.CreateKey(registry.CURRENT_USER, path, registry.ALL_ACCESS)
	if err != nil {
		return err
	}
	defer key.Close()
	return key.SetStringValue(name, value)
}

func deleteKeyTree(path string) error {
	key, err := registry.OpenKey(registry.CURRENT_USER, path, registry.ALL_ACCESS)
	if err != nil {
		if errors.Is(err, syscall.ERROR_FILE_NOT_FOUND) {
			return nil
		}
		return err
	}
	names, err := key.ReadSubKeyNames(-1)
	key.Close()
	if err != nil {
		return err
	}
	for _, name := range names {
		if err := deleteKeyTree(path + `\` + name); err != nil {
			return err
		}
	}
	err = registry.DeleteKey(registry.CURRENT_USER, path)
	if errors.Is(err, syscall.ERROR_FILE_NOT_FOUND) {
		return nil
	}
	return err
}

func RegisterFileAssociation(exe string) error {
	icons, err := ensureAssocIcons(exe)
	if err != nil {
		return err
	}
	// 旧版统一 ProgID 一并刷一遍：GetIntegrationStatus 与历史「打开方式」条目仍认它。
	legacy := classesRoot + assocProgID
	if err := setString(legacy, "", assocLabel); err != nil {
		return err
	}
	if err := setString(legacy+`\DefaultIcon`, "", fmt.Sprintf("\"%s\",0", exe)); err != nil {
		return err
	}
	if err := setString(legacy+`\shell\open\command`, "", commandFor(exe, "%1")); err != nil {
		return err
	}
	if err := setNoneValueAt(legacy, assocIgnoreDefaultFlag); err != nil {
		return err
	}
	for _, g := range assocGroups {
		icon := icons[g.name]
		for _, ext := range g.exts {
			progID := progIDFor(ext)
			prog := classesRoot + progID
			if err := setString(prog, "", "CaDt-DataLens (."+ext+")"); err != nil {
				return err
			}
			if err := setString(prog+`\DefaultIcon`, "", fmt.Sprintf("\"%s\",0", icon)); err != nil {
				return err
			}
			if err := setString(prog+`\shell\open\command`, "", commandFor(exe, "%1")); err != nil {
				return err
			}
			if err := setNoneValueAt(prog, assocIgnoreDefaultFlag); err != nil {
				return err
			}
			// 双写：新 ProgID（打开方式列表按此显示图标）+ 旧统一 ProgID（兼容历史条目）。
			for _, pid := range []string{progID, assocProgID} {
				path := classesRoot + "." + ext + `\OpenWithProgids`
				key, _, err := registry.CreateKey(registry.CURRENT_USER, path, registry.ALL_ACCESS)
				if err != nil {
					return err
				}
				err = setNoneValue(key, pid)
				key.Close()
				if err != nil {
					return err
				}
			}
			// Win11 22H2+ 资源管理器对已知后缀忽略 ProgID 的 DefaultIcon，
			// 改按 SystemFileAssociations\.<ext>\DefaultIcon 取图标，必须双写。
			if err := setString(classesRoot+`SystemFileAssociations\.`+ext+`\DefaultIcon`, "", fmt.Sprintf("\"%s\",0", icon)); err != nil {
				return err
			}
		}
	}
	appKey := classesRoot + `Applications\` + filepath.Base(exe)
	if err := setString(appKey, "FriendlyAppName", "CaDt-DataLens"); err != nil {
		return err
	}
	return setString(appKey+`\shell\open\command`, "", commandFor(exe, "%1"))
}

func UnregisterFileAssociation(exe string) error {
	if err := deleteKeyTree(classesRoot + assocProgID); err != nil {
		return err
	}
	for _, ext := range assocExtensions {
		if err := deleteKeyTree(classesRoot + progIDFor(ext)); err != nil {
			return err
		}
		// 只删我们写过的 DefaultIcon 值，保留 SystemFileAssociations\.ext 键本身
		// （可能还有别的程序的条目）；值不存在视为已清理。
		sfaPath := classesRoot + `SystemFileAssociations\.` + ext + `\DefaultIcon`
		if key, err := registry.OpenKey(registry.CURRENT_USER, sfaPath, registry.SET_VALUE); err == nil {
			_ = key.DeleteValue("")
			key.Close()
		}
		for _, pid := range []string{progIDFor(ext), assocProgID} {
			path := classesRoot + "." + ext + `\OpenWithProgids`
			key, err := registry.OpenKey(registry.CURRENT_USER, path, registry.ALL_ACCESS)
			if err != nil {
				if errors.Is(err, syscall.ERROR_FILE_NOT_FOUND) {
					continue
				}
				return err
			}
			err = key.DeleteValue(pid)
			key.Close()
			if err != nil && !errors.Is(err, syscall.ERROR_FILE_NOT_FOUND) {
				return err
			}
		}
	}
	if exe != "" {
		_ = deleteKeyTree(classesRoot + `Applications\` + filepath.Base(exe))
	}
	_ = deleteKeyTree(classesRoot + `Applications\CaDt-DataLens.exe`)
	// 图标目录整目录删除：里面只有本包解包的 .ico，删后重新注册会再解包。
	if dir, err := iconDir(); err == nil {
		_ = os.RemoveAll(dir)
	}
	return nil
}

func contextMenuEntries() []struct {
	path  string
	label string
	arg   string
} {
	return []struct {
		path  string
		label string
		arg   string
	}{
		{classesRoot + `*\shell\` + shellKeyName, "用 CaDt-DataLens 打开", "%1"},
		{classesRoot + `Directory\shell\` + shellKeyName, "用 CaDt-DataLens 打开文件夹", "%1"},
		{classesRoot + `Directory\Background\shell\` + shellKeyName, "在 CaDt-DataLens 中打开", "%V"},
	}
}

func RegisterContextMenu(exe string) error {
	for _, entry := range contextMenuEntries() {
		if err := setString(entry.path, "", entry.label); err != nil {
			return err
		}
		if err := setString(entry.path, "Icon", fmt.Sprintf("\"%s\",0", exe)); err != nil {
			return err
		}
		if err := setString(entry.path+`\command`, "", commandFor(exe, entry.arg)); err != nil {
			return err
		}
	}
	return nil
}

func UnregisterContextMenu() error {
	for _, entry := range contextMenuEntries() {
		if err := deleteKeyTree(entry.path); err != nil {
			return err
		}
	}
	return nil
}

// pathEntryFor 返回需要加入用户 PATH 的目录（exe 所在目录）。
func pathEntryFor(exe string) string {
	return filepath.Dir(exe)
}

// splitPathValue 拆分 PATH 字符串（容忍空段）。
func splitPathValue(value string) []string {
	parts := strings.Split(value, ";")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if strings.TrimSpace(p) != "" {
			out = append(out, p)
		}
	}
	return out
}

// userPathState 读取用户 Path（HKCU\Environment）与其 REG 类型。
func userPathState() (string, uint32, error) {
	key, err := registry.OpenKey(registry.CURRENT_USER, envSubKey, registry.QUERY_VALUE)
	if err != nil {
		return "", 0, err
	}
	defer key.Close()
	val, kind, err := key.GetStringValue("Path")
	if err != nil {
		if err == registry.ErrNotExist {
			return "", registry.EXPAND_SZ, nil
		}
		return "", 0, err
	}
	return val, kind, nil
}

func setUserPathValue(value string, kind uint32) error {
	key, err := registry.OpenKey(registry.CURRENT_USER, envSubKey, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer key.Close()
	if kind == registry.SZ {
		return key.SetStringValue("Path", value)
	}
	return key.SetExpandStringValue("Path", value)
}

func broadcastEnvironmentChange() {
	envName, _ := windows.UTF16PtrFromString("Environment")
	sendMessageTimeout.Call(
		uintptr(hwndBroadcast),
		uintptr(wmSettingChange),
		0,
		uintptr(unsafe.Pointer(envName)),
		uintptr(smtoAbortIfHung),
		1000,
	)
}

func isPathRegisteredFor(exe string) (bool, string, error) {
	exeDir := strings.ToLower(pathEntryFor(exe))
	value, _, err := userPathState()
	if err != nil {
		return false, "", err
	}
	for _, part := range splitPathValue(value) {
		if strings.ToLower(strings.TrimRight(part, "\\")) == strings.TrimRight(exeDir, "\\") {
			return true, value, nil
		}
	}
	return false, value, nil
}

func SetPathRegisteredFor(exe string, enabled bool) error {
	exeDir := pathEntryFor(exe)
	value, kind, err := userPathState()
	if err != nil {
		return err
	}
	parts := splitPathValue(value)
	kept := make([]string, 0, len(parts)+1)
	found := false
	for _, part := range parts {
		if strings.ToLower(strings.TrimRight(part, "\\")) == strings.ToLower(strings.TrimRight(exeDir, "\\")) {
			found = true
			if enabled {
				kept = append(kept, part) // 已在，保持原样
			}
			continue
		}
		kept = append(kept, part)
	}
	if enabled && !found {
		kept = append(kept, exeDir)
	}
	if enabled == found {
		return nil // 状态无变化
	}
	if err := setUserPathValue(strings.Join(kept, ";"), kind); err != nil {
		return err
	}
	broadcastEnvironmentChange()
	return nil
}

func (m *Registrar) SetFileAssociation(enabled bool) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if enabled {
		err = RegisterFileAssociation(exe)
	} else {
		err = UnregisterFileAssociation(exe)
	}
	if err != nil {
		return err
	}
	NotifyShell()
	return nil
}

func (m *Registrar) SetContextMenu(enabled bool) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if enabled {
		err = RegisterContextMenu(exe)
	} else {
		err = UnregisterContextMenu()
	}
	if err != nil {
		return err
	}
	NotifyShell()
	return nil
}

func (m *Registrar) SetPathRegistered(enabled bool) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	return SetPathRegisteredFor(exe, enabled)
}

func (m *Registrar) GetIntegrationStatus() (*IntegrationStatus, error) {
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	status := &IntegrationStatus{
		Executable: exe,
		// 新旧任一 ProgID 在册即视为已关联（旧统一 ProgID 仅作历史兼容）。
		FileAssoc: commandMatches(readDefault(classesRoot+assocProgID+`\shell\open\command`), exe) ||
			commandMatches(readDefault(classesRoot+progIDFor("json")+`\shell\open\command`), exe),
	}
	status.ContextMenu = true
	for _, entry := range contextMenuEntries() {
		if !commandMatches(readDefault(entry.path+`\command`), exe) {
			status.ContextMenu = false
			break
		}
	}
	registered, _, pathErr := isPathRegisteredFor(exe)
	if pathErr == nil {
		status.PathRegistered = registered
	}
	return status, nil
}
