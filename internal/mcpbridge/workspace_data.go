package mcpbridge

// workspace_data.go：落盘产物的落点分类与工作区数据根的重定向。
//
// A 类（工作区私有数据）：.cadt/gen/ 下的生成产物——跟随工作区数据根。
// B 类（项目环境）：saveTo 指向项目内其它位置的产物——留在主目录，不动。
//
// 桥是同 exe 的 headless 子进程（stdio MCP），拿不到宿主对象；工作区数据容器由
// 执行侧按调用注入（与 workspace 一样由执行侧覆盖模型给的值，模型碰不到）。
// 注入值必须落在应用数据根的 workspaces 目录之下，否则视为非法：模型不能借这个
// 参数把产物写到任意位置。

import (
	"fmt"
	"path/filepath"
	"strings"

	"datalens/internal/appdata"
)

// dataContainerArg 是执行侧注入的工作区数据容器参数名（追加 .cadt 即数据根）。
const dataContainerArg = "dataContainer"

// dataContainerOf 取执行侧注入的工作区数据容器；空串 = 项目内 .cadt（项目内模式）。
func dataContainerOf(args map[string]any) (string, error) {
	raw, _ := args[dataContainerArg].(string)
	container := strings.TrimSpace(raw)
	if container == "" {
		return "", nil
	}
	if !filepath.IsAbs(container) {
		return "", fmt.Errorf("%s 不是绝对路径", dataContainerArg)
	}
	base := appdata.Root()
	if base == "" {
		return "", appdata.ErrNoRoot
	}
	if !underDir(filepath.Join(base, "workspaces"), container) {
		return "", fmt.Errorf("%s 不在应用数据目录的 workspaces 之下", dataContainerArg)
	}
	return filepath.Clean(container), nil
}

// underDir 判断 p 是否在 dir 之下（含 dir 本身）；Windows 下大小写不敏感。
func underDir(dir, p string) bool {
	base := strings.ToLower(filepath.Clean(dir))
	target := strings.ToLower(filepath.Clean(p))
	return target == base || strings.HasPrefix(target, base+string(filepath.Separator))
}

// dataRootIn 解析工作区数据根（A 类落点）：容器非空 → <容器>/.cadt；否则 <root>/.cadt。
func dataRootIn(root, container string) string {
	if strings.TrimSpace(container) == "" {
		return filepath.Join(filepath.Clean(root), ".cadt")
	}
	return filepath.Join(filepath.Clean(container), ".cadt")
}

// rebaseToDataRoot 把「项目内 .cadt 之下」的落盘路径重定向到数据容器的 .cadt 之下。
// A 类（工作区私有数据）跟着数据根走；B 类（项目内其它位置）原样保留。
func rebaseToDataRoot(root, container, path string) string {
	if strings.TrimSpace(container) == "" {
		return path
	}
	src := filepath.Join(filepath.Clean(root), ".cadt")
	rel, err := filepath.Rel(src, path)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return path
	}
	return filepath.Join(dataRootIn(root, container), rel)
}
