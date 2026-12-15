package steward

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"datalens/internal/aitransport"
)

// 管家默认范围为全局（整台电脑），不要求用户先登记工作区；系统与受保护目录
// 始终禁止访问。前端 ai/steward/context.ts 有同口径的快速判定，这里才是权威。
const globalTargetID = "global"

var globalPathKeys = []string{"path", "paths", "filePath", "file", "cwd", "workdir", "workspace", "root", "dir",
	"sourcePath", "targetPath", "destinationPath", "directory", "outputPath"}

var deniedWindowsTop = map[string]bool{
	"windows": true, "program files": true, "program files (x86)": true, "programdata": true,
	"recovery": true, "system volume information": true, "$recycle.bin": true, "boot": true,
	"efi": true, "perflogs": true, "msocache": true, "config.msi": true, "windows.old": true,
	"$windows.~bt": true, "$windows.~ws": true,
}
var deniedUnixTop = map[string]bool{
	"etc": true, "usr": true, "bin": true, "sbin": true, "boot": true, "dev": true,
	"proc": true, "sys": true, "lib": true, "lib64": true, "system": true, "library": true,
}

var commandPathToken = regexp.MustCompile("(?i)[a-z]:[\\\\/][^\\s\"'`<>|&;]*")

func isGlobalID(id string) bool { return id == globalTargetID }
func isGlobalGrant(g grant) bool { return g.ID == globalTargetID }

// globalGrant 用用户主目录作为相对路径与命令默认目录；绝对路径不只限于主目录。
func globalGrant() grant {
	home := ""
	if h, err := os.UserHomeDir(); err == nil {
		home = filepath.Clean(h)
	}
	return grant{ID: globalTargetID, Root: home, Scope: "edit", Version: "global"}
}

func globalPathShape(path string) (windows bool, rest string, ok bool) {
	p := strings.TrimSpace(path)
	if p == "" {
		return false, "", false
	}
	p = strings.ReplaceAll(p, `\`, "/")
	p = strings.ToLower(p)
	if strings.HasPrefix(p, "//?/") {
		p = strings.TrimPrefix(p, "//?/")
	}
	if len(p) >= 2 && p[1] == ':' && p[0] >= 'a' && p[0] <= 'z' {
		rest := strings.TrimPrefix(p[2:], "/")
		return true, strings.Trim(rest, "/"), true
	}
	if strings.HasPrefix(p, "/") {
		return false, strings.Trim(p, "/"), true
	}
	return false, "", false
}

// dangerousGlobalPath 判定路径是否落在系统或受保护目录内（含子目录）。
func dangerousGlobalPath(path string) bool {
	windows, rest, ok := globalPathShape(path)
	if !ok || rest == "" {
		return false
	}
	top := strings.SplitN(rest, "/", 2)[0]
	if windows {
		return deniedWindowsTop[top]
	}
	return deniedUnixTop[top]
}

// coversDangerousGlobalPath 判定路径是否是系统盘/根目录本身（扫描类工具会递归
// 进入受保护目录，因此直接禁止从根发起；单层列目录仍允许）。
func coversDangerousGlobalPath(path string) bool {
	_, rest, ok := globalPathShape(path)
	return ok && rest == ""
}

func globalPathTarget(raw, base string) string {
	p := strings.TrimSpace(raw)
	if p == "" || strings.HasPrefix(strings.ToLower(p), "http://") || strings.HasPrefix(strings.ToLower(p), "https://") {
		return ""
	}
	if !filepath.IsAbs(p) {
		if base == "" {
			return ""
		}
		p = filepath.Join(base, p)
	}
	p = filepath.Clean(p)
	if resolved, err := filepath.EvalSymlinks(p); err == nil {
		p = resolved
	}
	return p
}

func globalDepth(args map[string]any) int {
	v, ok := args["depth"].(float64)
	if !ok {
		return 1
	}
	n := int(v)
	if n < 1 {
		return 1
	}
	return n
}

// checkedGlobalPolicy 是全局范围的权限文件替代：不读项目规则文件，只核对路径
// 不放行系统/受保护目录，也不允许从根目录发起递归扫描或把危险目录作为命令工作目录。
// 命令正文里的绝对路径做保守扫描；其余仍由前端逐次审批与运行确认兜底。
func checkedGlobalPolicy(g grant, call aitransport.ToolCall) (json.RawMessage, error) {
	var args map[string]any
	if json.Unmarshal([]byte(call.Arguments), &args) != nil {
		return nil, errors.New("无效工具参数")
	}
	source := args
	if call.Name == "app_control" {
		if params, ok := args["params"].(map[string]any); ok && params != nil {
			source = params
		}
	}
	scan := call.Name == "search_text" || call.Name == "glob" ||
		(call.Name == "list_dir" && globalDepth(args) > 1)
	check := func(raw any) error {
		text, ok := raw.(string)
		if !ok {
			return nil
		}
		p := globalPathTarget(text, g.Root)
		if p == "" {
			return nil
		}
		if dangerousGlobalPath(p) {
			return errors.New("全局范围不允许访问系统或受保护目录：" + p)
		}
		if scan && coversDangerousGlobalPath(p) {
			return errors.New("全局范围不允许从系统盘根目录发起扫描：" + p)
		}
		return nil
	}
	for _, key := range globalPathKeys {
		switch value := source[key].(type) {
		case string:
			if err := check(value); err != nil {
				return nil, err
			}
		case []any:
			for _, v := range value {
				if err := check(v); err != nil {
					return nil, err
				}
			}
		}
	}
	if call.Name == "app_control" {
		if err := check(source["target"]); err != nil {
			return nil, err
		}
	}
	for _, name := range []string{"command", "cmd", "script"} {
		text, ok := args[name].(string)
		if !ok || text == "" {
			continue
		}
		for _, token := range commandPathToken.FindAllString(text, -1) {
			if err := check(token); err != nil {
				return nil, err
			}
		}
	}
	return json.RawMessage("{}"), nil
}
